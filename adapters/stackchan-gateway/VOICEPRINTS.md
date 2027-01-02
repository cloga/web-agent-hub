# StackChan voiceprints

The gateway verifies up to **45 seconds per turn**. Longer or truncated turns cannot supply complete owner evidence. Enrollment has a separate **12-second limit**.

The gateway reports one to eight segments to the Hub. It splits speech at pauses and optional ASR sentence boundaries, merging across the shortest gaps first when more than eight regions are detected. Windows widen as needed to cover each region without gaps. The gateway also checks shorter slices locally so a brief second voice is not averaged away in a wide or merged window. These checks can veto a match without adding reported segments.

Strongly conflicting segments or a narrow lead between enrolled voices (`STACKCHAN_VOICEPRINT_MIN_MARGIN`, default `0.05`) can leave a turn unattributed. Speaker ranges are approximate. This cannot separate overlapping mono audio into independent tracks.

A turn with at least one clear match can pass `enrolled_only`. Multi-speaker or uncertain turns do not contribute adaptive samples or refresh the remembered speaker. Record enrollment samples alone. Mixed and clearly mismatched samples are refused before changing the profile.

For voice enrollment, speak alone for 2–8 seconds. Recordings over 12 seconds are rejected, not truncated for enrollment. Spoken feedback distinguishes this from a locked owner profile (unbind in the Web panel first), multiple speakers, a mismatch, an invalid name, the 20-profile limit and insufficient voiced audio. Only insufficient voiced audio after neural denoise can retry once with the same turn's high-pass audio. The retry runs all enrollment checks again and logs only a fixed reason and input type.

The Web voiceprint panel shows the last eight recognition records, including time ranges, scores and the decision reason. It does not show transcript text, audio, or voice vectors.

## Owner binding and turn evidence — 2027-01-01

`verified_at: 2027-01-01` · `recheck_trigger: device grant, profile identity, heartbeat recovery or handoff policy changes`

`related_assets: voiceprint-diarization.test.mjs, voiceprint-attestation.test.js, verify-voiceprint-ui.mjs`

**References.** OWASP recommends [least privilege and per-request authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) and [explicit allowlists for writable fields](https://cheatsheetseries.owasp.org/cheatsheets/Mass_Assignment_Cheat_Sheet.html). The existing speaker labels and general device commands provide neither owner consent nor proof of who spoke a particular turn.

**Adopted.** Only a signed-in owner can bind an existing profile ID and opt in on that gateway. A heartbeat can confirm or revoke a binding, never create one. Merging invalidates the binding even if the ID survives. Do not restore a locally revoked binding on restart or copy consent to another relay. Require the host's device grant, matching owner settings, a complete unambiguous match and fresh measurements. Keep only allowlisted fields under the server-issued session and turn IDs. Check the current grant and consent again before use.

**Rejected / deferred.** Names, prompt instructions and client-supplied verdicts are not credentials. Do not send embeddings or audio to the Hub, or treat similarity as liveness or a new login method. This slice records evidence only; Chief routing and approval policy are unchanged.

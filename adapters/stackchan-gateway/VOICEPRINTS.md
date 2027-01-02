# StackChan voiceprints

The gateway verifies up to **45 seconds per turn**. Longer or truncated turns cannot supply complete owner evidence. Enrollment has a separate **12-second limit**.

The gateway reports one to eight segments to the Hub. It splits speech at pauses and optional ASR sentence boundaries, merging across the shortest gaps first when more than eight regions are detected. Windows widen as needed to cover each region without gaps. The gateway also checks shorter slices locally so a brief second voice is not averaged away in a wide or merged window. These checks can veto a match without adding reported segments.

Strongly conflicting unmatched segments or a narrow lead between enrolled voices (`STACKCHAN_VOICEPRINT_MIN_MARGIN`, default `0.05`) can leave a turn unattributed, while two segments that both confidently match the same enrolled speaker do not trigger a false `mixed_speakers` rejection. Clean single-speaker turns attest a bounded duration-weighted score (`min(weightedScore, minSegmentScore + 0.10)` across all primary and local-check slices) so multi-window variance does not collapse valid turns while weak-segment injection stays blocked. Speaker ranges are approximate. This cannot separate overlapping mono audio into independent tracks.

A turn with at least one clear match can pass `enrolled_only`. Multi-speaker or uncertain turns do not contribute adaptive samples or refresh the remembered speaker. For streaming turns longer than 12 seconds, identification uses high-pass audio to avoid multi-second offline neural denoise stalls; shorter turns that fail solely with `low_rms` after neural denoise retry once with the same turn's high-pass audio (never retrying score mismatches). The `sherpa-onnx` backend uses a default energy floor of `80` PCM16 RMS (legacy spectral remains `120`). Record enrollment samples alone. Mixed and clearly mismatched samples are refused before changing the profile.

For voice enrollment, speak alone for 2–8 seconds. Recordings over 12 seconds are rejected, not truncated for enrollment. Spoken feedback distinguishes this from a locked owner profile (unbind in the Web panel first), multiple speakers, a mismatch, an invalid name, the 20-profile limit and insufficient voiced audio. Only insufficient voiced audio after neural denoise can retry once with the same turn's high-pass audio. The retry runs all enrollment checks again and logs only a fixed reason and input type.

The Web voiceprint panel shows the last eight recognition records, including time ranges, scores and the decision reason. It does not show transcript text, audio, or voice vectors.

## ONNX scoring, energy floor & backend-aware attestation — 2027-01-02

`verified_at: 2027-01-02` · `recheck_trigger: voiceprint model upgrade, diarization window budget change, or attestation threshold review`

`related_assets: voiceprintDiarization.mjs, asrTurnDiagnostics.mjs, onnxVoiceprint.mjs, gatewayAudioRuntime.mjs, deviceGatewayAuth.js, voiceprintAttestation.js, deviceVoiceprintDiagnostics.js`

**References.**
- [k2-fsa/sherpa-onnx Node.js speaker identification (`3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx`)](https://github.com/k2-fsa/sherpa-onnx/blob/master/nodejs-addon-examples/test_speaker_identification.js) and [VAD-segmented speaker identification](https://github.com/k2-fsa/sherpa-onnx/blob/master/python-api-examples/speaker-identification-with-vad.py) use `threshold = 0.60` over full VAD speech segments rather than legacy `0.68` spectral floors.
- [ERes2NetV2 (Interspeech 2024 / arXiv:2406.02167)](https://ar5iv.labs.arxiv.org/html/2406.02167) and [modelscope/3D-Speaker `infer_sv.py`](https://github.com/modelscope/3D-Speaker/blob/master/speakerlab/bin/infer_sv.py) show higher embedding variance on short (<2 s) slices than full utterances, causing `Math.min` across many short slices to under-accept valid single-speaker turns.

**Adopted.**
1. **Bounded duration-weighted attestation score** (`min(weightedScore, minSegmentScore + 0.10)`) when every primary and local-check slice cleanly matches the same speaker, plus `hasDissimilarPair(..., { skipSameMatched: true })` so two distinct acoustic prototypes of the same speaker do not trigger false `mixed_speakers` (unknown/cross-speaker segments and enrollment remain strictly rejected).
2. **Heartbeat-verified backend-aware Hub floors**: `0.56` score and `0.10` margin when the registered gateway heartbeat confirms `backend === 'sherpa-onnx'`; legacy `0.68` / `0.08` unchanged for `spectral` or unconfirmed backends. Client payloads cannot spoof backend selection.
3. **High-pass long-turn identification, fail-closed truncation & ONNX RMS alignment**: streaming turns `> 12 s` extract voiceprints from high-pass audio while marking `truncated: true` if decoded PCM exceeds `45 s`; `deviceVoiceprintDiagnostics` raises `MAX_AUDIO_MS` to `45_000`; `low_rms` after neural denoise retries once on high-pass; `DEFAULT_ONNX_MIN_RMS = 80` with safe env parsing.

**Rejected / deferred.**
- Best-of-two score cherry-picking between neural-denoised and high-pass audio (rejected: high-pass fallback is restricted solely to `low_rms` / `insufficient_voiced_audio`).
- Enabling unsupervised `autoAdapt` or voice re-enrollment on Owner-bound profiles (rejected: preserves anti-poisoning security).

## Owner binding and turn evidence — 2027-01-01

`verified_at: 2027-01-01` · `recheck_trigger: device grant, profile identity, heartbeat recovery or handoff policy changes`

`related_assets: voiceprint-diarization.test.mjs, voiceprint-attestation.test.js, verify-voiceprint-ui.mjs`

**References.** OWASP recommends [least privilege and per-request authorization](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) and [explicit allowlists for writable fields](https://cheatsheetseries.owasp.org/cheatsheets/Mass_Assignment_Cheat_Sheet.html). The existing speaker labels and general device commands provide neither owner consent nor proof of who spoke a particular turn.

**Adopted.** Only a signed-in owner can bind an existing profile ID and opt in on that gateway. A heartbeat can confirm or revoke a binding, never create one. Merging invalidates the binding even if the ID survives. Do not restore a locally revoked binding on restart or copy consent to another relay. Require the host's device grant, matching owner settings, a complete unambiguous match and fresh measurements. Keep only allowlisted fields under the server-issued session and turn IDs. Check the current grant and consent again before use.

**Rejected / deferred.** Names, prompt instructions and client-supplied verdicts are not credentials. Do not send embeddings or audio to the Hub, or treat similarity as liveness or a new login method. This slice records evidence only; Chief routing and approval policy are unchanged.

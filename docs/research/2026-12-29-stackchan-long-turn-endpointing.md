# StackChan Long-Turn Conversational Endpointing Benchmark & Guardrails

- **verified_at**: `2027-01-01` (segmentation follow-up)
- **recheck_trigger**: Volcengine item, edit or close contract changes, new semantic EOU model, or recurring long-turn loss / premature cutoff.
- **related_assets**:
  - `adapters/stackchan-gateway/src/vad.mjs`
  - `adapters/stackchan-gateway/src/continuationWatch.mjs`
  - `adapters/stackchan-gateway/src/audioFrontend.mjs`
  - `adapters/stackchan-gateway/src/gateway.mjs`
  - `adapters/stackchan-gateway/src/gatewayAsrTurn.mjs`
  - `adapters/stackchan-gateway/src/volcengineStreamingAsr.mjs`
  - `adapters/stackchan-gateway/src/volcengineAsrSegments.mjs`
  - `adapters/stackchan-gateway/src/streamingAsr.mjs`
  - `adapters/stackchan-gateway/src/index.mjs`

## 1. Verified Benchmarks

1. **LiveKit Agents — Turn-Taking Tuning & Turn Handling Options**
   - Sources: https://docs.livekit.io/agents/logic/turns/tuning/ (crawled 2026-12-23), https://docs.livekit.io/reference/agents/turn-handling-options/ (crawled 2026-12-26)
   - Key contracts: Separates endpointing delay range (`min_delay` 0.5s to `max_delay` 3.0s), adapts delay dynamically to conversational context, uses preemptive generation before final turn confirmation (canceling on user continuation), and guards against false interruptions.
2. **Pipecat / Daily — Smart Turn v3**
   - Sources: https://raw.githubusercontent.com/pipecat-ai/smart-turn/main/README.md (crawled 2026-11-07), https://github.com/Teraflop-Inc/pipecat-docs/blob/main/pipecat-cloud/guides/smart-turn.mdx (crawled 2026-12-01)
   - Key contracts: Uses lightweight Silero VAD to isolate pause boundaries and evaluates turn completion over the utterance context only at silence windows rather than relying on a single fixed acoustic silence timer.
3. **OpenAI Realtime API — Semantic VAD**
   - Source: https://developers.openai.com/api/docs/guides/realtime-vad (crawled 2026-12-27)
   - Key contracts: Contrasts fixed acoustic `server_vad` with `semantic_vad`, which keeps short definitive statements fast while extending silence patience substantially when words trail off or leave syntax incomplete.
4. **Volcengine Doubao Realtime ASR v3 — Manual vs. Server VAD Framing**
   - Source: https://docs.volcengine.com/docs/doubao-voice/real-time-speech-recognition (updated 2026-12-30)
   - `server_vad` commits items; only `session.closed` confirms the drain. Manual commits need ≥300 ms (20–30 s recommended; auto-commit at 50–60 s including silence). `session.close` flushes shorter tails.

## 2. Adopted Guardrails & Executable Contracts

1. **Exact sub-frame Silero silence accounting (`audioFrontend.mjs`, `vad.mjs`)**: Track 32ms sub-frame `anySpeech` and `trailingSilenceMs` inside `acceptPcm16()` so a 300ms Opus evaluation window where speech stops near the end counts only exact trailing silence (e.g., 96ms), eliminating the previous ~200ms phantom silence inflation.
2. **60-second long-utterance envelope (`vad.mjs`, `audioFrontend.mjs`)**: Raise default `DEFAULT_MAX_UTTERANCE_MS` from `15_000` to `60_000` and Silero `maxSpeechDuration` from `15` to `60` (`bufferSizeInSeconds: 65`) so continuous storytelling/explanations are not guillotined at 15s while staying aligned with Volcengine's 60s segment ceiling.
3. **Length- & Chinese-syntax-aware tiered endpointing (`computeSemanticSilenceMs`)**:
   - Short self-contained queries/acks (`<=16` chars, e.g., `现在几点了？`, `好的`, `换成灿灿吧`): fast-cut at `700ms`.
   - Short neutral turns: `1100ms` base. Strip trailing ASR `。` before classification; it is neither a handoff nor another clause. Explicit closing questions and long-turn requests such as `帮我总结一下` hand off at the base threshold.
   - Long statements (`>=3.2s` speech, `>=18` chars, `>=2` nonempty clauses or continuation): `2100ms`. Monologues (`>=10s`, `>=45` chars or `>=4` clauses): `2700ms`. An explicit `STACKCHAN_VAD_LONG_SILENCE_MS` overrides both statement tiers.
   - Incomplete clauses — dangling punctuation, stutters, thinking fillers, bare numerals, truncated modifiers, transitions / framing nouns and 1–5 character starts after a comma, enumeration comma or semicolon: `2100ms` short, `3300ms` long/continued. Fresh partials defer a silence end for up to `350ms`, bounded by the long-incomplete ceiling. Inactivity waits at least the current threshold + `300ms` and rechecks late partials before firing.
4. **Idle `no_speech` ASR deferral & cumulative multi-segment partials (`gateway.mjs`, `volcengineStreamingAsr.mjs`, `streamingAsr.mjs`)**: Abort idle streaming ASR sessions when `no_speech` fires and wake a fresh session on `onSpeechStart` with bounded pre-roll replay; prepend completed segments to live `onPartial` updates before `finish()`.
5. **Pre-TTS Continuation Capture & Turn Merge (`continuationWatch.mjs`, `gatewayAsrTurn.mjs`)**:
   - During STT and agent thinking, require 3 frames by default (one 180ms window at 60ms/frame, not three windows). Silero has its own 250ms onset; use an RMS floor of 120 with Silero, otherwise `max(270, round(1.5 × base RMS))`. Explicit continuation overrides still apply. Reject undecodable audio. Check `lastContinuationReason`, `lastContinuationRms` and `lastContinuationRmsThreshold` in gateway diagnostics.
   - Before `tts:start`, cancel the superseded turn and resume with pre-roll (default cap: 3 merges). With a current cumulative partial and `>=10s` raw history, or when over budget, retain text and send only new audio to ASR. A resolved transcript also needs no history replay. Strip a spurious period at an unfinished join, not between complete sentences.
   - Otherwise replay within budget, including short turns without partials. An older saved prefix alone cannot cover the current in-flight segment: if over budget without a fresh partial, keep that STT running. Empty/noise continuation STT can recover a recent saved prefix. See `opus-vad-pipeline.test.mjs` and `turn-trace-and-silent-listen.test.mjs`.
6. **Separate recognition from endpointing (#1506)**: Default to 800 ms server VAD. Order by predecessor within each socket, replace only smart window sources, and publish cumulative partials. Neither final event ends a turn. After 22 s without a final, drain the old socket alongside the next one; manual mode commits in place. Keep finals on timeout, retry only missing PCM with available Azure, and flag a timeout-only partial if no final survives. `volcengine-asr-segments.test.mjs` checks reverse delivery and 60 s byte continuity.
7. **Separate usable text from provider success**: With zero Volcengine finals, let the gateway own `auto` mode's full-turn Azure REST fallback and count the WS failure once. Three consecutive failures must route the fourth turn directly to Azure streaming. With surviving finals, recover only gaps. Neither Azure text nor a timeout partial counts as a Volcengine final; usage tracks the actual WS bytes separately from REST.

## 3. Rejected / Deferred Alternatives (Why)

- **Ending the local turn on server VAD**: Acoustic pauses cannot distinguish thinking from yielding the floor. Keep Silero, semantic silence and pre-TTS continuation in charge.
- **Globally increasing static VAD silence to 2.5–3.0s**: Rejected because it would penalize every short voice command (`现在几点了？`, `大声点`) with +1.5–2.0s dead air.
- **Bundling Smart Turn v3 ONNX weights into `stackchan-gateway`**: Deferred because the gateway is a zero-dependency Node package deployed to modest LAN hosts; sub-frame Silero + semantic tiered endpointing + pre-TTS continuation merge resolves premature cutoffs at zero added latency and zero model footprint. Revisit if production `telemetry.continuations` remains high.

## Playback follow-up (verified 2026-12-30)

- [StackChan firmware dependency pin and board configuration](https://github.com/m5stack/StackChan/tree/main/firmware) use xiaozhi `v2.5.2` and a CoreS3 codec with a speaker reference. [Xiaozhi's speaking-state implementation](https://github.com/78/xiaozhi-esp32/blob/v2.5.2/main/application.cc) disables its voice processor outside `realtime` and treats ordinary `tts:stop` as normal completion, not a queue flush. Recheck those contracts when the firmware pin changes.
- [LiveKit interruption tuning](https://docs.livekit.io/agents/logic/turns/tuning/) separates interruption qualification from endpointing. Adopt a short sustained-speech gate on verified AEC audio, not a global listen cooldown: hold the continuation watcher until reply start, cap the audible cue tail at 120 ms, and use a scoped stop plus new ASR context once actual reply audio starts.
- Do not infer AEC from `realtime` or accept packet-size fallback during playback. Require the opt-in firmware capability and test old-frame suppression, no-AEC fallback, bad Opus, genuine onset replay, and nonmatching session cancellation. Leave the patched firmware opt-in until physical latency and echo measurements exist.

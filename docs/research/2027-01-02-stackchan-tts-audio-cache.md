# StackChan TTS audio cache — 2027-01-02

**Decision:** store the final device packets, not the upstream audio. A repeated fixed response should require neither a synthesis request nor a transcode. Keep normal conversation streaming; never prewarm generated replies.

## Local measurement

Linux, Node 22.24.0, FFmpeg n9.0.2-17-g2a571b6068 (libopus), temporary local directory. One sequential pass per row through all 24 [catalog entries](../../adapters/stackchan-gateway/src/staticPhrases.mjs). The same mock provider returned a 1 s WAV (16 kHz mono PCM16, 440 Hz sine, amplitude 8000); the real `transcodeAudioToOpusPackets` ran at 24 kbit/s, 60 ms frames, unscaled. Counts are calls to the mock and to the real encoder. Times are `performance.now()` around `await cache.prepare(text)`, including cold writes, excluding instance construction, subtitle delay, pacing and transport. Percentiles use nearest rank.

| Pass | TTS | FFmpeg | Packets | p50 ms | p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Empty directory | 24 | 24 | 408 | 18.951 | 20.029 |
| Same process, same cache | 0 | 0 | 408 | 0.028 | 0.078 |
| Fresh instance, same directory | 0 | 0 | 408 | 0.239 | 0.539 |

Both warm passes matched all 408 cold packets byte for byte. Raw Opus: 69,888 bytes. The 24 packs used 73,416 bytes including framing, creation time, voice/alert digests and checksum. Per-packet Base64 alone would use 93,696 bytes before JSON (packs save 21.6%). No cloud, robot, physical disk cold-start, provider quota or end-to-end latency was measured. The repeatable acceptance signal is **zero calls on a hit**, not a timing threshold.

## Design and verification

- [Home Assistant TTS](https://github.com/home-assistant/core/tree/dev/homeassistant/components/tts): memory + disk LRU, shared production, remove from the index before unlink. Here the filename is the SHA-256 of canonical synthesis settings, device profile and normalized text. Only the two alert literals have a profile-matched offline boot fallback.
- [Azure latency guidance](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/how-to-lower-speech-synthesis-latency): limit speculative concurrency (default two), share work with interactive callers, never let a cancelled subscriber cancel another playback.
- [LiveKit TTS models](https://docs.livekit.io/agents/models/tts/) and [Piper voices](https://github.com/rhasspy/piper): keep provider, model, voice, language, style and prosody distinct. Hardware gain is not encoded; software gain is part of the identity.

Run `node --test adapters/stackchan-gateway/test/{tts-audio-cache,network-alert,speed-presets-and-cue}.test.mjs` for replay, cancellation, voice A → B → A, privacy, capacity, corruption and offline checks. [Configuration and rollback](../../adapters/stackchan-gateway/README.md#static-tts-audio-cache).

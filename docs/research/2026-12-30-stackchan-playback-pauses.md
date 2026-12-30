# StackChan playback pause diagnosis

- verified_at: 2026-12-30
- recheck_trigger: Device playback receipts or sentence-aligned bidirectional TTS audio become available, or the pacing model changes.
- related_assets: `playbackPause.mjs`, `audioCodec.mjs`, `deviceE2eTelemetry.js`, `device-telemetry.js`

[RFC 7005](https://www.rfc-editor.org/info/rfc7005/) separates de-jitter buffer metrics from transport observations; [Web Audio scheduling](https://developer.mozilla.org/en-US/docs/Web/API/AudioBufferSourceNode/start) distinguishes playback time from elapsed wall time. StackChan has no device-side playback timestamps. Its diagnostics estimate audible silence from the pacer's scheduled playout horizon, not from time between WebSocket sends. They do not measure silence encoded within the TTS audio, or per-sentence boundaries within a single bidirectional TTS audio stream.

- Compute boundary silence only when the previous paced chunk established a horizon. Attribute the exposed portion before enqueue to generation and the exposed portion before preparation finishes to synthesis/encoding. Report in-chunk underruns separately so a boundary refill does not count as both.
- Measure turn and chunk starts at actual first packet send. Subtitle-only turns retain their legacy first-output time in TTFA but do not report audio timing or a pause diagnosis. Keep 12 chunk and gap samples, with maxima and total silence across the entire turn. Use 150 ms as the classification threshold; historical rows without new measurements get no classification.
- Keep two synthesis/encoding preparations at most, preserve playback order, and start no more preparation once cancelled or after losing the owned playback epoch. Do not add independent provider calls, change coalescing, or change pacing to collect metrics.
- After deployment and gateway rollout, run the `web_live` probe within 30 minutes: on an authorized StackChan, run a plain multi-sentence reply and a tool-backed reply and compare the fresh gateway `/control/telemetry/e2e` result, Hub-projected turn, and diagnostics panel at 360 px and desktop. Check first-packet timings, bounded samples, suppression attribution, and no raw text in the new fields. A local fixture is not a live pass.

# PWA Azure TTS Reply Playback

Verified contracts: 2027-01-02. Recheck when changing the Speech Broker (`POST /api/speech/tts`), Markdown code/link rendering, or browser playback policy.

## Overview

The mobile-first PWA provides pure **Azure TTS** playback for visible assistant replies. No browser ASR or microphone recording is included (mobile users use native voice keyboards).

- **Manual Read Aloud / Stop**: Every visible assistant reply exposes a monochrome speaker action (`朗读` / `停止语音`). Stopping playback cancels only TTS synthesis and audio playback, never an active agent turn.
- **Low-Latency Chunking & Lookahead Prefetch**: Prose is extracted using the repository's Markdown fence and inline-code rules (excluding fenced code blocks including nested/unterminated/blockquoted fences, images, case-insensitive raw URLs, absolute paths, long hashes/epoch IDs, and inline code expressions while preserving short readable inline terms such as English UI labels and concise `fn()` names). The first chunk breaks early (`<= 220` chars at a sentence boundary) for fast first audio, subsequent chunks cap at `1000` chars (within the Broker's `1200`-char limit and safe across UTF-16 surrogate pairs), and the next chunk prefetches in the background only after the current chunk starts playing. Prose longer than `12000` characters is rejected explicitly rather than silently truncated.
- **Opt-In Auto-Read (Default OFF)**: Available in the composer overflow menu (`#composer-more-menu`). Reads only newly arriving completed assistant replies after opt-in, retains session-scoped seen IDs across pagination / return-to-latest and `syncingSessionState` / `loadingSession`, and resets to OFF on session switch or sign-out.

## Security, Privacy & Lifecycle

- Calls authenticated same-origin `POST /api/speech/tts` with `{ provider: "azure", fallback: false, featureTag: "pwa_tts" }`. Reuses existing Hub authentication, rate limits, and capability budget governance (incurs configured Azure Speech usage).
- Never requests microphone permissions, never exposes cloud keys or gateway tokens to the browser, never silently falls back to Volcengine or browser `speechSynthesis`, and persists no audio in browser storage.
- Cancels in-flight requests (`AbortController`), pauses audio, and revokes all Blob URLs immediately on stop, session switch, sign-out, `visibilitychange (hidden)`, `pagehide`, or `offline`.
- Handles mobile autoplay restrictions (`NotAllowedError`) by exposing an explicit `播放语音` resume action in both normal chats and readonly watch views.

## Verification & Post-Deploy `live_e2e`

- Pre-merge fixtures (`web/pwa-tts.test.mjs`, `scripts/test/github-auth-ui.test.mjs`, `npm run test:web`) verify Markdown filtering, chunking, prefetch, blocked-playback recovery, pagination/sync deduplication, and 360/390/1280px DSH/Copilot layouts. Fixtures do not prove physical phone speaker/production readiness.
- Post-deployment `live_e2e` (within 10 minutes of SWA deploy): open the authenticated HTTPS PWA, trigger `朗读` on a real assistant reply, verify audible Azure MP3 playback, confirm `停止语音` and session/background transitions halt playback cleanly with zero 4xx/5xx errors.

## Verified References

- [HTMLMediaElement.play() & autoplay policy](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/play)
- [Cloud Capability Broker (`POST /api/speech/tts`)](research/2026-12-27-cloud-capability-broker.md)

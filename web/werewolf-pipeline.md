# Werewolf voice pipeline

verified_at: 2026-12-12
recheck_trigger: Changes to projected game snapshots, TTS routes or playback policy.
related_assets: werewolf-audio.js; app.js; werewolf-pipeline.test.mjs

The existing game-scoped TTS route is retained. While one line plays, the next
two requests share an in-memory cache (at most three ObjectURLs). Played,
failed and stopped URLs are released. No new audio dependency is needed.

An actual playback start permits one step request, only during autoplay and
never during a human turn, pause, manual replay or pending reveal. Both step
responses and realtime refreshes use the same reveal boundary: public lines
appear at their audio turn; phase, seat deaths, private channels and results
remain on the previous snapshot until the entire batch finishes.
Public lines and the speaking caption reveal only after actual playback starts,
never while TTS is loading or browser autoplay is blocked.

Stop, pause, room/view changes and deletion increment the audio epoch, abort
pending TTS/step work and discard unrevealed entries. Aborting HTTP cannot
undo a server mutation: after a canceled step, resume synchronizes with a GET
before issuing another POST. The flight stays locked until its promise settles.
Human and generic mutating actions also register an abortable flight, so an
interrupted action cannot leave a stale human turn stranded without a GET.
In paused voice mode, incoming snapshots synchronize only the boolean `paused`
control flag, never the revision, public history, seats, phase or winner. They
keep the resynchronization requirement set; resume loads the latest projection
through the normal reveal boundary. Text mode continues to apply immediately.

Verified references:
- https://developer.mozilla.org/en-US/docs/Web/API/AbortController/abort
- https://developer.mozilla.org/en-US/docs/Web/API/URL/revokeObjectURL_static
- https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay

Rejected: multiple speculative steps, early full-snapshot rendering and a
persistent audio cache (unbounded memory and stale-room playback risks).

Executable guardrails: `node --test web/werewolf-pipeline.test.mjs`, followed
by `node scripts/verify-ci-local.mjs`. These cover the two-line window, URL
release, single-flight eligibility, conservative reveal and epoch cleanup.

# Werewolf moderator: public timeline and live stage

verified_at: 2026-12-12
recheck_trigger: Changes to game projection, audio queue lifecycle, browser playback policy, or stage rendering.
related_assets: api/src/lib/gameWerewolf.js; web/werewolf.js; web/app.js; scripts/test/werewolf-ui.test.mjs

## Verified references

- [MDN autoplay guide](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay): audible playback may be rejected despite an earlier gesture; surface an unlock action rather than silently dropping speech.
- [MDN SpeechSynthesis.pause](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/pause): browser speech has its own lifecycle, separate from HTML audio.
- [MDN prefers-reduced-motion](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion): provide a reduced-motion presentation without removing status information.
- [WAI button pattern](https://www.w3.org/WAI/ARIA/apg/patterns/button/) and [WCAG non-text contrast](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html): use native command buttons, visible focus, and identifiable control boundaries (at least 3:1 contrast).

## Gap and adopted guardrails

The existing queue handled player speeches and synthetic vote/finish summaries, but omitted phase narration. The static processing label did not distinguish a pending AI request from a stalled interface.

- Persist moderator events once in the existing public channel with `kind: 'moderator'` and the existing monotonic event ID; reads/projections never create events.
- Night rituals depend only on phase and round, even when a role has died. Announce deaths only at settlement, without cause, potion use, hidden roles, or attack/check targets. Hunter identity becomes public only with its public skill.
- For Werewolf, replay the public timeline in order, not separate speech/result arrays; deduplicate by event ID. Preserve the existing Undercover path.
- Route narration to the existing reserved moderator voice (`zh-CN-XiaochenNeural`), distinct from player voices; use the existing Azure endpoint and browser fallback.
- Stopping, leaving, or switching to text must invalidate in-flight playback. Autoplay rejection must expose a retry gesture.
- Update elapsed time on the status node, not via a full-page render; use theme tokens, wrapping, and reduced-motion CSS.
- Shared audio-stop controls retain a bordered surface when idle, highlight playing/queued audio, and remain operable during AI work. The stage adds a compact shortcut during playback. Stop is a command, not an `aria-pressed` toggle. Reject ghost-only urgent controls and a separate audio framework; existing tokens and cancellation paths suffice. State/click tests and three-theme narrow-screen contrast/layout checks verify this follow-up.

The backend phase/projection/TTS tests and frontend queue/stage tests enforce these contracts.

## Rejected / deferred

- New audio dependencies or streaming speech services: unnecessary; existing Azure and browser channels already meet the contract.
- New phase names or a parallel event store: would duplicate the authoritative phase machine and break existing saved games.
- Role-specific night status details in the public stage: would reveal private information to blind spectators.

# Sandbox RPG: private perspectives and director pacing

verified_at: 2026-12-12
recheck_trigger: Changes to game projection, storage concurrency, shared turn execution, or browser audio lifecycle.
related_assets: api/src/lib/gameSandboxRpg.js; api/src/functions/games.js; api/src/lib/store.js; web/sandbox-rpg.js; api/test/sandbox-rpg*.test.js; scripts/test/sandbox-rpg*.test.mjs

## Verified benchmarks

- [OWASP LLM prompt injection prevention](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html): separate instructions from untrusted content; minimize capabilities and exposed data. Prompt wording alone is not an authorization boundary.
- [MDN SpeechSynthesis.cancel](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis/cancel): cancellation must remove queued utterances and stop current speech, independently of HTML audio.
- Repo reference: `2026-12-12-werewolf-moderator.md`, existing public-event audio queue and storage ETag tests establish the integration pattern. This change uses no new CLI, model API, or audio service.

## Gap and executable guardrails

The registry had competitive games but no open-ended director scene. Reuse its
dispatch/projection/notification seams, not Werewolf rules or safe-default dialogue.

- A 30-second loop is template → create → step → visible character reaction → inject a world event or private whisper. Start paused; manual steps stay paused even while pending and after reopening. Only explicit `continuous:true` steps persist browser-scheduled continuous play. No artificial win/loss or background server loop.
- Creation validates 2–6 AI seats against accessible online hosts/models. Three immutable templates yield independent editable copies. No adapter changes: both runners consume the existing `game.turn` no-tools contract.
- Prompts explicitly construct the actor perspective: public biographies/story, own personality/goal/whispers only. JSON-escape angle brackets so dialogue cannot terminate a fabricated instruction boundary. Require `no_tools`, `disableMcp`, and `disableSkills` on dispatch.
- ACL runs before reads/actions/steps. The game member and authorized app owner receive director fields; unrelated projections/summaries never include goals, whispers, reply caches or claim credentials. Notifications carry IDs/revision only.
- Persist a storage-CAS protected claim before dispatch. Replies must match host/seat/turn/revision/expiry. Every director intervention invalidates the prompt snapshot, so late results cannot overwrite edits. Concurrent steps return 409.
- Keep 48 public events, eight whispers per character, and 16 public events per prompt. Bound each editable/output field. JSON/fenced/text extraction discards reasoning fields. Failed nodes retry/fail over to idle online alternatives; exhaustion visibly pauses, never fabricates a story.
- Reuse public event-ID audio deduplication/cancellation and narrator voice; private whispers are never narrated. Preserve input drafts across updates, token-based themes, CSP-safe DOM construction, and wrapping 360/390px touch controls.

Engine/API/frontend tests codify these boundaries. Full six-stage CI plus real
browser interaction/layout checks and independent Critic review gate delivery.

## Rejected / deferred

No new game framework, parallel audio queue, adapter protocol, server autoplay
daemon, or vector memory. These duplicate working seams or create unnecessary
execution/storage scope. No promise of semantic secrecy after a director chooses
to publish a secret as a world event; projection boundaries protect private inputs,
not intentional public disclosure.

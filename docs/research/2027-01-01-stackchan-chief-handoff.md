# StackChan: one turn, one read-only Chief handoff

verified_at: 2027-01-01
recheck_trigger: changes to device grants, turn evidence, Chief queue delivery or session visibility
related_assets: `api/src/lib/voiceChiefHandoff.js`, `api/test/voiceprint-attestation.test.js`, `scripts/verify-voiceprint-ui.mjs`

## References and gap

- [OWASP Transaction Authorization](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html): authorization must be server-enforced, short-lived and specific to a single operation. Slice 1 attests the speaker for 60 seconds, not consent to a series of instructions.
- [OWASP Logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html): correlate outcomes without logging credentials or unnecessary sensitive data. Existing callback entries disappear on consumption.

## Adopted

- Recheck the gateway grant and current binding while claiming the exact server turn with session compare-and-swap. Never accept a speaker label or client approval as proof.
- Restrict auto-dispatch to the five diagnostic categories, exclude private and write-shaped requests, and pin read-only execution including busy queues. Independent explicit approval is required on fallback.
- A local edit restriction is not a Hub permission. Preserve the tighter `chiefReadonly` handoff scope across queueing and recovery. Both adapters expose only enumerated reads; Hub mutation handlers check persisted source and active turns, not caller approval flags.
- Project voice evidence out of member responses unless the viewer is a signed-in Owner. A host acting for an Owner does not inherit audit visibility. Check both list and history responses, including transient queue evidence, without mutating the stored session.
- Keep matching bounded receipts on both sessions (30 each), separate from transient callbacks. Store only the selected identity, scores, times, IDs, category, summary and short preview for a successful check, not raw audio, embeddings or the full attestation. Display the five latest device receipts to the owner.

## Rejected / deferred

Session-wide consent and sticky follow-ups cannot establish who spoke this turn. No new biometric database or external log service is needed. Term matching is conservative triage, not a replacement for the execution-mode restriction.

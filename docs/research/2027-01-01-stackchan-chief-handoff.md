# StackChan: one turn, one scoped Chief handoff

verified_at: 2027-01-01
recheck_trigger: changes to device grants, turn evidence, Chief queue delivery or session visibility
related_assets: `api/src/lib/voiceChiefHandoff.js`, `api/test/voiceprint-attestation.test.js`, `scripts/verify-voiceprint-ui.mjs`

## References and gap

- [OWASP Transaction Authorization](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html): authorization must be server-enforced, short-lived and specific to a single operation. Slice 1 attests the speaker for 60 seconds, not consent to a series of instructions.
- [OWASP Logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html): correlate outcomes without logging credentials or unnecessary sensitive data. Existing callback entries disappear on consumption.
- [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests): scope retries to matching parameters and return the prior outcome. A turn ID alone cannot recognize a repeated requirement on the next turn.

## Adopted

- Recheck the gateway grant and current binding while claiming the exact server turn with session compare-and-swap. Never accept a speaker label or client approval as proof.
- Keep the 60 s ingress check. Only a verified ledger entry may be claimed within 300 s of verification; require complete, non-sticky, single-speaker coverage and current device consent. Diagnostic status questions are not commands. The five diagnostic categories stay read-only even in busy queues and after manual approval.
- Separately allow `dev_requirement_intake` only with a bound Owner and a server-only opt-in, off by default. Limit it to isolated worktree development and PR with CI and independent Critic. Costs/trading, privacy, host operations, destructive changes, external communications and policy changes require a web decision.
- For 15 minutes match the source session, scope and normalized summary **and** prompt. Compare pending fingerprints within the inbox CAS; return the previous decision or active turn instead of creating another. Different content, rejected requests and completed turns are not cross-turn retries.
- A local edit restriction is not a Hub permission. Preserve the tighter `chiefReadonly` handoff scope across queueing and recovery. Both adapters expose only enumerated reads; Hub mutation handlers check persisted source and active turns, not caller approval flags.
- Project voice evidence out of member responses unless the viewer is a signed-in Owner. A host acting for an Owner does not inherit audit visibility. Check both list and history responses, including transient queue evidence, without mutating the stored session.
- Keep matching bounded receipts on both sessions (30 each), separate from transient callbacks. Store category, fixed explanation, scores, times and correlation IDs, not names, speech, prompt previews, embeddings or the full attestation. Display the five latest device receipts to the owner.

## Rejected / deferred

Session-wide consent and sticky follow-ups cannot establish who spoke this turn. Avoid fuzzy matching or summary-only reuse: it could conflate different targets. No new biometric database or external log service is needed. Term matching is conservative triage, not a replacement for the execution-mode restriction.

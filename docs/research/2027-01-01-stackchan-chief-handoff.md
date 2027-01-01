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
- Only a bound Owner with a separate opt-in (default off) can authorize low-risk, non-private voice actions. `dev_requirement_intake` is an optional hint, not a capability. Server flag `0` overrides consent; `1` alone never grants it. Costs/trading, privacy, operations, destructive changes, external communications, protected policies, agent self-modification and unsafe voice evidence require a web decision. Development still requires an isolated worktree, PR, CI and independent Critic.
- Ordinary non-voice Owner actions try the Hub first. The POST is a dispatch, not a dry run: only `403 HANDOFF_APPROVAL_REQUIRED` permits prompting and resubmitting after confirmation. Never retry a timeout or unrelated error. Exercise this through the shared Bridge and real API handler in `api/test/chief-handoff.test.js`.
- For 15 minutes match the source session, scope and normalized summary **and** prompt. Compare pending fingerprints within the inbox CAS; return the previous decision or active turn instead of creating another. Different content, rejected requests and completed turns are not cross-turn retries.
- A local edit restriction is not a Hub permission. Preserve the tighter `chiefReadonly` handoff scope across queueing and recovery. Both adapters expose only enumerated reads; Hub mutation handlers check persisted source and active turns, not caller approval flags.
- Project voice evidence out of member responses unless the viewer is a signed-in Owner. A host acting for an Owner does not inherit audit visibility. Check both list and history responses, including transient queue evidence, without mutating the stored session.
- Keep matching bounded receipts on both sessions (30 each), separate from transient callbacks. Store category, fixed explanation, scores, times and correlation IDs, not names, speech, prompt previews, embeddings or the full attestation. Display the five latest device receipts to the owner.

## Rejected / deferred

Session-wide consent and sticky follow-ups cannot establish who spoke this turn. Avoid fuzzy matching or summary-only reuse: it could conflate different targets. No new biometric database or external log service is needed. Term matching is conservative triage, not a replacement for the execution-mode restriction.

# Structured work-order quotes

verified_at: 2026-12-12
recheck_trigger: notice metadata, work-order ownership or quote protocol changes
related_assets: web/app.js; api/src/functions/sessions.js; api/test/work-order-quotes.test.js; scripts/verify-dispatch-ownership-ui.mjs

## Verified references and gap

- [MDN aria-label](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-label):
  native buttons support explicit accessible names.
- [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html):
  authentication does not authorize access to another resource.
- Repo prior art: `setPendingReplyTo`, `getWorkOrder(roomId, workOrderId)` and
  `anomalyInbox.redact`. Notices previously lacked quote actions and their plain
  content could be stale or empty.

## Adopted / executable guardrails

- Both metadata variants use the existing quote banner; clicking never sends.
  Native buttons expose `aria-label="引用该派单"` and have 32px touch targets.
- Dispatch rows carry message IDs and reuse the existing jump highlight.
  The rendered browser fixture verifies both adapters and mobile/desktop layouts.
- Snapshots are looked up only in the current session partition; both returned
  room and work-order IDs must match. Foreign metadata cannot grant access.
  A same-source notice already stored in this session remains quotable using
  its visible metadata when no local snapshot exists.
- Structured fields precede bounded errors; backend redaction uses the existing
  helper. Unit cases cover current status, secret-bearing errors, missing
  snapshots, storage failures, long titles and ordinary-message compatibility.

## Rejected / deferred

- No adapter changes or new protocol: both adapters consume the shared API prompt.
- No arbitrary cross-room lookup or inferred ownership from notice metadata.
- No screenshot upload, auto-send or inline HTML/CSP exceptions.

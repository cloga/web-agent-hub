# Missed handoffs (L2, #45)

The [Azure supervisor](https://learn.microsoft.com/en-us/azure/architecture/patterns/scheduler-agent-supervisor)
and [controller](https://kubernetes.io/docs/concepts/architecture/controller/) patterns compare durable intent
with observed state. A [timer](https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-timer)
is a trigger, not proof of delivery. Apply the [triage](2026-12-work-order-lead-triage.md) and
[dispatch](2026-12-12-super-master-fire-and-forget-benchmarks.md) constraints:

- Reuse the minute sweep's existing snapshot. Claim one page of 32 orders per room every 15 minutes
  by session CAS without changing activity timestamps. This bounds additional work, not the original
  sweep's historical query. Large rooms need multiple intervals. No model or browser polling.
- Require a matching isolated terminal reply, expired preparation lease and unchanged run before using
  the existing no-verdict path. Neither silence nor a healthy long-running turn is an exit.
- A hidden handback source plus a matching completed or retired turn is not a disposition.
  Append, continuation, verification and human intervention change the ledger; never infer progress
  from generated prose. Ignore missing provenance, live or pending turns and revoked access.
  Reserve a generation before dispatch; retries of that reservation reuse the same queue key.
  Limit new generations to three per order, at least 30 minutes after delivery. Leave exhaustion
  unresolved, without generating an approval. A missing or evicted settlement record fails closed.

Run `node --test --test-name-pattern=quarter-hour api/test/super-master-verifier.test.js`.
The tests exercise the real queue with a controlled clock and simulated PubSub, not live hosts.
## Priority follow-up recovery (#49, verified_at: 2026-12-14)

[Kubernetes controllers](https://kubernetes.io/docs/concepts/architecture/controller/) reconcile
observed state; [AWS's outbox guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)
separates durable intent from idempotent delivery. [GitHub](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)
does not guarantee automatic redelivery. None of these mechanisms prove that an expired turn stopped.

- Reuse `roomBatchTimeoutSweep` and its existing complete snapshot. Inspect at most 32 outstanding
  wake receipts per room per tick; freeze each rotation's upper ID and advance in process memory,
  not by recency or offset. No cursor writes. The timer logs
  scanned count, oldest outstanding age, errors and successful scan time, without order or member details.
- Stage the same turn ID, durably enqueue it out of sight of host polling, then bind the attempt
  and publish the session's active turn. A source message is not queue evidence. Resume a staged
  cohort using the same pending row and current owner, runner, lock and source round; expired
  unexposed preparation without a pending row can release without charging an attempt.
- Check the original session/turn
  even after rollover; never acknowledge pending work in recovery. An unmatched, missing or unsafe
  terminal receipt stays unresolved with a reason; a known model rejection stays parked for explicit
  route correction (#81), not a retry of the same model.
- A bound completed or zero-side-effect pre-start receipt can rearm once after the existing single
  15-minute / batch 30-minute cooldown, within the same three-attempt budget. A reserved successor
  is linked without a model only if its persisted provenance and current ACL match; no link is
  evidence of acceptance, merge, or deployment. No new timer, queue, model fallback or PR ledger.

Run `node --test --test-name-pattern='registered followup sweep' api/test/work-order-followup.test.js`.
Recheck on queue settlement or model-evidence changes. DeliveryPlan integration and cross-source
deduplication remain outside this slice; #38 owns atomic queue settlement and triage lease fixes.

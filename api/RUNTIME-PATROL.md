# Runtime anomaly inbox and patrol foundation

## Automatic polling is opt-in (2026-12-21)

Set the API app setting `HUB_ENABLE_POLLING_MONITORS` to `1` or `true`
(case-insensitive, surrounding whitespace ignored) to enable Super Master
cadence, PR governance patrol, factory metamonitor, issue omission patrol
timers, and patrol-initiated LLM wakes. Unset or any other value leaves these
off. Room batch timeouts, WatchBatch, queue recovery, follow-up hooks,
terminal wakes, dependency dequeue, and verification retries still run.
Factory health reports cadence and metamonitor liveness as `paused` with
reason `polling_monitors_disabled`, not as a missed trigger. Snapshot age
and genuine active control-plane faults are still reported. Manual read-only
GETs remain available with no model calls.

## Work-order closure (2026-12-17, #517)

- A continuation without a replacement follow-up registers a fresh hook with
  the original condition, goal, terminal-wake setting and owner, but only for
  the authenticated hook owner with current access to the runner and lineage.
  Its identity is scoped to the new order; disposed and cancelled hooks stay closed.
- Exhausted `lead_triage_incomplete` orders appear in Needs Decision, without
  creating an approval or relaxing an existing one. The factory patrol posts
  one durable notice per exhausted order. A stalled dependency records `stalled`,
  `stallReason`, and `stalledAt` and durably queues one read-only wake per stall
  episode for the dispatching member's Super Master, including in shared Groups.
  A confirmed recovery or different blocker permits a later wake; an unavailable
  PR read alone does not reset an episode. Poll and native replay recheck the
  episode and authorization. Confirmed-idle receiptless wakes clear silently;
  native-context rejection can replay once, with failures kept out of the user
  queue. Unreachable or deferred notices do not consume the patrol's claim budget.
  Active recovery on the root or a valid successor suppresses stall detection.
  The scheduler's permanent-block, promotion and quiet-window P0 rules still apply.
- An online host's running execution node can fail with
  `orphan_running_turn_lost` after three consecutive complete heartbeat
  inventories miss its turn ID, at least 180 seconds after it started and with
  no recent turn activity, pending delivery or terminal receipt to reconcile.
  Runtime changes, gaps, draining, and incomplete inventories break the
  sequence. Confirmed worker restarts retain their existing faster recovery path.
  Old adapters without IDs or verified zero counts do not trigger orphan recovery.

After deployment, verify the manifest revision and run a disposable canary
on each adapter: continue a test order with a hook, exhaust a synthetic
triage and inspect the owner's inbox/one notice, stall a downstream test
dependency, and drop a disposable execution turn. Within 15 minutes verify the
persisted stall, one handled Super Master wake, and the orphan reason against heartbeat timestamps, with no
orphan before three misses or 180 seconds. A local fixture is not production
evidence.

Member-authenticated read routes:

- `GET /api/super-master/anomalies?hours=24&category=api_5xx&minOccurrences=2`
- `GET /api/super-master/reflection?days=7`
- `GET /api/super-master/patrol/presets`

Owners can inspect all retained observations; other members only see their own
session observations or host-only telemetry for accessible hosts. Unattributed
HTTP failures are owner-only. Samples are bounded and redact common credential
patterns; never intentionally submit credentials or private payloads.

Anomalies retain up to 500 hourly fingerprint buckets for seven days, with
optimistic concurrency in Azure Table Storage. Counts describe retained
observations, not a lossless audit log. Window boundaries have one-hour bucket
granularity. Host `deferred` observations become recurring at two observations;
repeated heartbeats can represent continued deferral rather than new attempts.
The directory summary is optional, below 200 bytes, and dropped first on budget
pressure. Reflection supports 1–30 days of retained work-order evidence; anomaly
evidence remains limited to seven days. High duration means at least 20 minutes.

`POST /api/super-master/patrol/presets` with
`{"presetId":"daily-platform-patrol","timeZone":"Asia/Shanghai"}` saves one
idempotent desired scheduled-task template per member and preset. The other
preset is `weekly-dreaming-reflection`. Schedules are local to the explicit IANA
time zone. Install the returned template through the existing host scheduler;
saved templates report `pending_host_installation`, not a fictitious running
job. This backend foundation neither installs host jobs nor sends messages.
Existing host `scheduledTasks` heartbeat telemetry remains the execution ledger.
L1/L2 repairs must remain bounded and evidenced; L3 decisions stay with humans.

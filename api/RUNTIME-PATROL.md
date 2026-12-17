# Runtime anomaly inbox and patrol foundation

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

## Independent verifier recovery (2026-12-17)

An eligible completed delivery with no verifier route is `waiting_verifier`,
not a human decision or a lead-triage round. The due sweep rechecks after
2, 5, 10 and 15 minutes; five failures or 35 minutes without a usable route
end the automatic retry in `verification_route_unavailable`. The receipt
contains only bounded host IDs and reason codes. Healthy Copilot heartbeats
can expedite review across paged room and work-order ledgers; scans that run
out of budget resume on a later heartbeat. The due sweep covers missed edges.
Patrol reconciles a stuck wait only once its retry deadline has passed.
Exhausted verification and merge follow-ups are handed back without
authorizing downstream work, and WatchBatches account for them as unresolved
rather than reporting verification or merge success.
Projects count verifier waits as pending verification and exclude both waits
and exhaustion from recent completions. An exhausted route alone cannot
satisfy a terminal or verified dependency; patrol records it as a dead
prerequisite after the normal quiet period if no live replacement or valid
delivery evidence exists.

Old `lead_triage_incomplete` rows qualify for recovery only with matching
transient triage provenance (including bound unresolved child results), zero
review rounds, valid `pr_ready` evidence and no superseding or in-progress
recovery. The Hub checks replacement links across the owner's Super Master
sessions, including rolled-over phases, and rereads the open PR, CI and review
base before dispatch. These rows do not wake lead triage. The original order
and all review, pivot and approval budgets are preserved.

The [Kubernetes controller pattern](https://kubernetes.io/docs/concepts/architecture/controller/)
motivates sharing one deterministic reconciliation path across events and
patrol. [Azure Table conditional updates](https://learn.microsoft.com/en-us/rest/api/storageservices/update-entity2)
motivate reusing the work order's ETag and preparation lease instead of
adding a queue or relying on a process-local lock. Recheck these guarantees
if the work-order store or verifier dispatch lease changes.

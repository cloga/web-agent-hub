# Proactive scan and server cadence

verified_at: 2026-12-12
recheck_trigger: Sensor1 storage/heartbeat schema changes, expanded repair whitelist,
or migration/deletion of the authoritative member Super Master session.

## Benchmarks and gap

- [Azure Functions timer trigger](https://learn.microsoft.com/en-us/azure/azure-functions/functions-bindings-timer):
  Node v4 `app.timer`, persisted schedule monitoring on supported Functions hosting.
- [Static Web Apps Functions restrictions](https://learn.microsoft.com/en-us/azure/static-web-apps/apis-functions):
  managed SWA Functions support **HTTP only**, not timers/Durable Functions.
  Authenticated host heartbeats must drive production cadence; the existing timer
  is only an additional trigger on compatible hosting. No new cloud infrastructure.
- [Temporal retry policies](https://docs.temporal.io/encyclopedia/retry-policies):
  explicit bounded attempts and replay-aware side effects. Keep durable claims and
  combine persistent CAS claims with stable dispatch keys and idempotent backend
  recovery; a lease alone does not make arbitrary callbacks exactly once.
- Local contracts: `store.mutateSession` retries ETag conflicts; heartbeat
  `scheduledTasks` is host-reported metadata, not an executable scheduler. This change
  adds separately labelled `directory.serverTasks`, never host telemetry entries.

## API and integration contract

Authenticated `GET /api/super-master/proactive-scan` reuses `resolveSuperMasterCaller`.
Returns `{generatedAt, mode:"scan_only", findings}`. Findings contain only fixed
summaries/actions, category, defect, severity, autoFixable, dedupeKey, targetHostId,
and recentlyDispatched, plus projectRepo and ACL-checked roomId/workOrderId for scoped
backend repairs. No message bodies, raw errors or anomaly text.
Each target across live nodes, target lists and config snapshots must pass ACL;
member-owned sessions and hidden workspaces are checked before aggregation.
Timeout detection reuses `isWorkOrderTimeout`.

Authenticated `GET /api/super-master/cadence` returns definitions/settings;
human-member-only `PUT` accepts a nonempty object of boolean switches:
`{"daily_proactive":false,"weekly_dreaming":true}`. Defaults are enabled, persisted
on the first tick/settings mutation and never overwrite disabled state.

Parent production heartbeat integration, **after host authentication**:
`await runSuperMasterCadence({store, nowMs, dispatch, repair, triggerHostId: authenticatedHostId})`
from
`lib/superMasterCadence.js`; returns `{completed, dispatched, repaired, mode:"active"}`.
Only members with an authorized non-verifier Super Master session on that host
are considered. Heartbeats from different hosts still share the same member CAS,
so no host can reset switches or duplicate due tasks. Metadata scans retain current
member ACLs; this is a trigger, not delegation of arbitrary host authority.
The optional supported-hosting timer can omit triggerHostId to consider all members.
Do not invoke cadence only from UI GETs: they merely expose definitions/settings.
Optional `members` is a deterministic test seam; production loads configured members.
The oldest member-owned non-verifier Super Master session (createdAt,
then sessionId) is authoritative. CAS claims have five-minute leases and fenced
completion. Pending actions retain the same frozen dispatch body/key after failures;
the standard gated dispatcher resumes its original durable order/session/turn IDs.
Host ACL changes never move/reset member switches; scans still apply current ACLs.
Keep that authoritative session stable; no cross-session settings migration is added.

**Bounded execution:** daily cadence persists up to 8 current metadata findings and
executes at most 3 diagnoses/backend repairs. Weekly Dreaming dispatches one actual
readonly work order to an online supported adapter with a visible matching project
workspace. Explicitly incompatible telemetry or recent isolation failures exclude
a route. Existing adapters omit positive readiness flags: unknown routes are labelled
`runtime_preflight`, never confirmed ready. Their existing SDK/scoped-tools guards
must establish isolation before tool execution or fail closed; no adapter fallback
to unrestricted execution is permitted. Prompts contain only authorized metadata
(up to 4 session pointers); no conversation bodies or private previews.
Both readonly envelopes prohibit external communications, profile/configuration edits,
installation, authentication, permission changes, restarts and upgrades.
`dispatch` uses the parent's standard
`async ({store,ownerSession,member,body}) => {status,jsonBody:{workOrder,deduplicated}}`
contract. It must preserve dispatch-key idempotence; policy/ACL/risk failures propagate
with their response status, code and bounded error detail, never a success timestamp.

Only eligible timeout continuation and stalled verifier reconciliation are
`autoFixable:true`. Timeout recovery requires an accessible Super Master dispatch
owner; ordinary room timeouts remain scan-only findings and cannot reserve an
unsupported repair that blocks cadence completion.
`repair({finding,ownerSession,member})` receives the actual
authorized work-order owner, not necessarily the cadence leader. Findings carry
`defect: "orphan_timeout" | "stalled_verification"`, roomId, workOrderId and dispatchKey.
The parent revalidates current ACL/state and invokes its existing budget-preserving
recovery. Every durable replay rechecks the exact frozen execution session, workspace
ID/path and project against current ACLs; another workspace cannot authorize it.
Success requires `{status:2xx,jsonBody:{workOrder}}`; timeout success must
identify a replacement. Pending verifier restart intent remains discoverable through
fresh preparing/pending_verification states so backend CAS can safely resume it.
No generic configuration repair or superseded-ledger mutation is authorized.

Persistent member-level `(subjectHostId,defect)` action circuits span projects,
sessions and concurrent heartbeats for 24 hours. Successful records expire exactly
at 24h; failed/ambiguous reservations retain their stable key and resume after the
five-minute lease. Pending reservations replay even after their original signal
disappears; unresolved reservations prevent a successful task timestamp.
Verifier reconciliation commits its keyed repair receipt atomically with restart
completion, allowing cadence to acknowledge an already completed repair after a crash.
Timeout reconciliation resolves the durable replacement reference on retries.
Due cadence gets first use of the heartbeat maintenance budget; room sweeps use
the remaining time. Failures are exposed as `automation.status:"failed"` without
blocking liveness or pending-turn discovery, and the anomaly inbox stores fixed
`cadence_failure` codes. Task status includes `lastFailureAt` and `lastFailureCode`.
Repair callbacks must be backend-idempotent. A valid action reuses its dispatch
key for at most two attempts; an expired, no-longer-authorized/routable or exhausted
action becomes a compact 24-hour dedupe receipt, not a pending reservation.
Cadence state is limited to 8 action records and 28,000 UTF-8 bytes. Prompts are
limited to 1,800 characters.
Scans report recentlyDispatched only for actual ACL-visible proactive repair orders
with matching dedupeKey/project in `(now-24h,now]`; readonly diagnoses are explicitly
marked `automationMeta.operation:"diagnosis"` and do not masquerade as repairs.

Optional Sensor1 extension contract:
`store.listRuntimeAnomalies({memberId,since}) -> Array<{memberId,sessionId,hostId,
projectRepo,category,createdAt,...}>`. Absence skips aggregation; storage failures
propagate. A record must match member AND accessible session AND project AND session
host/participant. Capability-pack sync failure is detectable through this scoped
signal only: current heartbeat sanitization does not carry pack-sync state; no
adapter changes or raw-log scraping are introduced.

The canonical `store.listAnomalies()` inbox is also consumed after integration of
the runtime-patrol foundation. Member/session/host/project bindings are resolved
against the same visible scope, including work-order references when present.
Projectless Super Master ask failures stay host/session-scoped and never imply a
project binding; they are suggestions only, not automatic repair inputs.
Unattributed platform failures produce only a fixed owner-only finding; messages
and samples never leave the scan. Host scheduler presets remain independent saved
templates; the enabled server cadence does not install or activate those host jobs.

### Production first-order canary and daily investigation (#166)

Verified 2026-12-20. Recheck if the managed SWA preflight, runtime routing contract,
or adapter release source changes. [Google SRE canarying](https://sre.google/workbook/canarying-releases/)
motivates using version-bound real traffic rather than a successful build;
[Prometheus alerting practices](https://prometheus.io/docs/practices/alerting/)
motivate using recurring symptoms or confirmed high-impact failures rather than
generic scans. This is a passive assertion, not a staged rollout or rollback gate.

- The default managed production SWA preflight generates `api/production-release.json`
  from the exact checkout SHA and both adapter package versions. On the canonical
  `HUB_PUBLIC_URL`, the first fully handed-off, change-enabled, new Super Master order
  for `cloga/web-agent-hub` creates `protocol-probe` row `!post-deploy-canary:<SHA>`.
  Concurrent dispatches cannot overwrite the first recorded handoff. Read-only,
  deterministic delivery, verification intentionally disabled, automation and
  continuation are excluded. To pass, the order and its turn envelopes must use
  `hub_unified_premerge`, and each participating adapter's heartbeat must match its
  exact release version. A missing receipt is unconfirmed. A passing receipt proves
  production routing to the durable pending-turn path, not host ACK, Critic or merge.
- A recorded canary mismatch or failed production upload/live probe produces a
  scoped inbox alert. A merge without deployment confirmation or a confirmed
  deployment still waiting for its required live probe/canary after 15 minutes
  also produces an alert. These alerts never substitute for release evidence.
- Daily readonly investigations require a recent corroborated inbox anomaly (at least
  two occurrences within 24h in the same authorized scope, or one critical signal),
  a fresh, open, actionable owner-bound P0 factory patrol alert, a verified failed
  production upload on a visible order, or a failed current-release canary. Only
  allowlisted metadata, evidence pointers and a tailored next check enter the prompt.
  Ordinary host health suggestions are scan-only; existing deterministic repairs,
  action budgets, durable replay and ACL checks are unchanged. Healthy daily runs
  persist success without creating an LLM work order; weekly Dreaming is independent.
- No synthetic traffic, new scheduler, paid service or manual production probe.
  Verify with `node --test api/test/post-deploy-canary.test.js api/test/session-queue-api.test.js api/test/super-master-cadence.test.js scripts/test/deployment-boundaries.test.mjs`.

Timeout continuation retains the initial instruction and all ordered append/rework
instructions, refusing oversized effective history rather than truncating boundaries.
Its root fence is finalized before replayable source retirement, so a crash cannot
archive the source while leaving descendant continuation permanently locked.

## Executable guardrails / deferred choices

`node --test api/test/super-master-proactive.test.js api/test/super-master-cadence.test.js`
proves ACL filtering, privacy, supersession, progress age, actual-repair 24h boundary,
real dispatch/callback invocation, concurrent idempotence, disabled state and crash replay.
Red was observed before production implementation (both new modules absent).
Temporal, new packages/resources, arbitrary automatic fixes and adapter scheduler
changes are deliberately deferred: existing storage/CAS, gated readonly dispatch and
whitelisted backend recovery meet the bounded contract without new costs.

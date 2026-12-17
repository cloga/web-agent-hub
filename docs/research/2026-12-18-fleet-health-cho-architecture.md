# Fleet Health: deterministic Layer 1, CHO Layer 2

`verified_at: 2026-12-18` · Recheck when heartbeat semantics, updater safety, or fleet-wide alert scope changes.
Related: `api/src/lib/fleetHealth.js`, the factory tick, `api/test/fleet-health.test.js`, and the Devices panel.

| Verified reference | Adopted practice |
|---|---|
| [Kubernetes Node Problem Detector](https://kubernetes.io/docs/tasks/debug/debug-cluster/monitor-node-health/) | Stable node conditions are separate from diagnostic events; a host finding is not itself a fleet incident. |
| [NodeHealthCheck](https://github.com/medik8s/node-healthcheck-operator/blob/main/docs/configuration.md) | Gate remediation by sustained evidence and bounded blast radius; stop new actions during a storm-cooldown window. |
| [Consul health checks](https://developer.hashicorp.com/consul/docs/reference/service/health-check) | Require consecutive failure observations before promoting transient observations into actionable conditions. |

**Gap and executable contract.** Hub heartbeats already collect signals; what was missing was stable defect identity, persistent debounce and a safe update reservation.

- Exact `version:`, `auth:`, `toolchain:`, `probe:`, `git:`, `resource:` and `host:` keys carry severity and remediation class. Muting preserves details but removes the finding from active metrics and decisions. Long/non-GitHub repo IDs use a stable SHA-256 suffix; reports also carry the normalized repo.
- A soft warning opens after two distinct tick observations or a still-present 10-minute signal; recovery resets its observation. Offline laptops get a 30-minute grace. Optional local tooling is informational when not required. Only unreadable storage or zero confirmed healthy online registered capacity with non-archived owner Project repositories may page the fleet plane. Muting an observation cannot make an offline host online.
- Only `version:update_available` may dispatch an update. Reserve the existing host/defect probe slot with CAS **before** dispatch, recheck idle (`activeTurnsCount === 0`), online, enabled, unmuted and updater policy from storage, and send at most one update per tick. Uncertain delivery consumes the 24-hour cooldown. An explicit owner bypass skips that cooldown only, not the in-flight reservation or safety checks.
- **Layer 2 CHO handoff:** use the canonical host/key and unmuted open `l2_cho_diagnose` evidence for a separate, deduplicated diagnosis, not automatic execution. Auth, credentials and unsupported updates remain `l3_human_required`; Layer 1 never calls a model or dispatches CHO.

**Deferred:** no polling agent, diagnostic model, timers, tables, auto-login, or forced restart. Reuse the read-only owner API and both adapters' existing managed update transport.

**Production verification (pending merge/deploy):** Within 10 minutes of observing a deployment covering the merge, Hub verifies owner/reader health and factory-plane ACLs, zero side effects on GET, and the 360px Settings panel against the deployed URL. Exercise mute/readback/replay/cleanup only on an authorized fixture node. Observe a real, eligible DSH or Copilot update transport and cooldown receipt if one occurs; do not generate a live update for the canary. Record revision, bounded observation interval and outcomes; absent fixture or receipt is unverified.

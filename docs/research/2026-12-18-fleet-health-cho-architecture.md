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
- Only `version:update_available` may dispatch an update. Both stores retain the host veto and distinguish reported zero turns with a complete empty inventory from a legacy/inferred zero. Reserve the existing host/defect slot with a conditional write **before** dispatch, then recheck safety from storage. Send at most one update per tick. Uncertain delivery consumes the 24-hour cooldown; owner bypass skips that cooldown only.
- **Layer 2 CHO handoff:** use the unmuted, open canonical host/key for deduplicated diagnosis, not automatic execution. Verified SSH auth/owner failures are immediately open `l3_human_required`; a timeout or failed probe is not proof of sign-out. Credentials and unsupported updates remain L3; Layer 1 never calls a model or dispatches CHO.

**Deferred:** no polling agent, diagnostic model, timers, tables, auto-login, or forced restart. Reuse the read-only owner API and both adapters' existing managed update transport.

**Production verification (pending merge/deploy):** Within 10 minutes of observing a deployment covering the merge, Hub verifies owner/reader health and factory-plane ACLs, zero side effects on GET, and the 360px Settings panel against the deployed URL. Exercise mute/readback/replay/cleanup only on an authorized fixture node. Observe a real, eligible DSH or Copilot update transport and cooldown receipt if one occurs; do not generate a live update for the canary. Record revision, bounded observation interval and outcomes; absent fixture or receipt is unverified.

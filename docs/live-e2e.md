# Post-deployment verification

[Tracking issue #234](https://github.com/cloga/web-agent-hub/issues/234) separates the contract and protocol loopback (Part 1) from deployment automation (Part 2) and dashboard/Digest reporting (Part 3).

## What counts as evidence?

| State | Evidence | Does not establish |
| --- | --- | --- |
| `pr_ready` | PR head SHA and successful CI for that revision | Merge or deployment |
| `merged` | Confirmed merge of that PR | Production manifest switch |
| `deployed` | Production manifest identifies the deployed commit | Working behavior on a live target |
| `live_verified` / `live_failed` | Result of the declared probe for that deployment, with timestamp and evidence | Results for any other commit, host or track |

No production trigger or dashboard is installed by Part 1. A local fixture passing, a successful PubSub send, or a missing historical declaration is **not** a live pass. An exempt change does not acquire a synthetic probe receipt.

## Missing merge callbacks

For [unified pre-merge orders](https://github.com/cloga/web-agent-hub/issues/251), the existing minute sweep checks an expired merge lease or `MERGE_UNCONFIRMED` result without waiting for the original DSH or Copilot host to reconnect. A timeout or server error while sending the command also leaves its intent open through the lease; an explicit rejection does not. Managed SWA still needs an authenticated heartbeat from a host. The sweep only [reads the PR](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request); it never sends another merge command. A registered `pr_merged` follow-up for that PR waits for confirmation instead of using a model to poll.

Use `get_task_status` with the original work-order ID to inspect `mergeState.reconciliation`. The Hub reserves at most three reads, one and then two minutes apart, within 15 minutes of the first claim. Restarts do not reset the budget. Unknown evidence leaves the order in flight with an owner, reason and next check. At exhaustion the next action is `inspect_merge_evidence`, not another write. A matching late host receipt can still settle the order.

Only a non-draft merged PR matching the repository, PR number, reviewed head and dispatch window, with a full merge commit SHA, can settle the read-back. The Hub rechecks access, delivery generation, CI, review and applicable head-bound approval. As in [Symphony's reconciliation loop](https://github.com/openai/symphony/blob/main/SPEC.md#85-active-run-reconciliation) and [Argo's inconclusive analysis](https://argo-rollouts.readthedocs.io/en/latest/features/analysis/#inconclusive-runs), a failed read is not evidence of execution failure. Confirmation records `merged` and retains the declared probe track; deployment, host rollout and live acceptance still require separate evidence.

Following [AWS's idempotent request guidance](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/), retries of one review share a request ID; a new review of the same head is a different intent. Older IDs require the matching isolated review recorded before dispatch. Both callback and read-back paths recheck the current owner. A follow-up packet prepared before a merge reservation must be rechecked before delivery, not sent from a stale snapshot.

## Declare the track at PR delivery

Add `"live_e2e": { "track": "protocol_live" }` to the `pr_ready` JSON object, alongside `prNumber` and `headSha`. Choose the observation that can actually establish the feature works:

| `track` | Intended observation after deployment |
| --- | --- |
| `web_live` | A browser exercises the deployed user interaction. |
| `api_live` | A request verifies the deployed API behavior. |
| `protocol_live` | The targeted host receives a Hub-only dry run and returns a correlated receipt. |
| `canary_observation` | A bounded canary observation identifies the revision, time and result. |
| `exempt` | All changed paths are documentation or tests. No probe runs. |

Omitting the declaration preserves legacy orders; it does not mean `exempt`. Do not send `null` or extra configuration keys. Exemption uses the bound PR's changed paths, not a worker's self-reported file list or risk tier. An unknown or incomplete diff cannot establish exemption. The verifier checks a maximum of 100 changed files, including both ends of a rename. For larger changes, declare a live track.

## Use the protocol loopback

1. With an authenticated Hub owner session, `POST /api/hosts/{hostId}/protocol-probes` with `{"dryRun":true,"targetDeploymentCommit":"<40 lowercase hex digits>"}`. Use the commit read from the production manifest; the probe does not discover it. A `202` supplies `runId` and `expiresAt`; it means **dispatched**, not passed.
2. Read `GET /api/hosts/{hostId}/protocol-probes/{runId}` with the same owner access. Only the matching host may post the challenged receipt. A `passed` result includes the adapter version, target commit and round-trip `latencyMs`. The target commit is correlated request data, **not** a host measurement (`deploymentCommitIndependentlyObserved: false`).
3. Stop polling by `expiresAt`. Treat `pending`, `expired`, `send_failed`, missing or replaced runs as **no pass**. Only one unexpired probe per host can be in flight; retain the result before starting the next one. Part 1 records probe bookkeeping only; it does not advance the work order's release stage.

## Why test the outer frame?

[PR #219](https://github.com/cloga/web-agent-hub/pull/219) fixed dispatch of a command that the host must accept only from the Hub. Under the [Azure Web PubSub JSON subprotocol](https://learn.microsoft.com/en-us/azure/azure-web-pubsub/reference-json-webpubsub-subprotocol#message-response), the outer message carries the group or server origin. Origin is transport metadata; a field in the application payload cannot grant server authority. The loopback exercises delivery and receipt, not a merge, runner turn, or model invocation.

**Maintenance:** verified 2026-12-15. Recheck the fixtures and static gate when changing the subprotocol, delivery primitive, or adapter frame parser. Do not substitute direct envelope injection for wire coverage or introduce a paid synthetic runner for this probe.

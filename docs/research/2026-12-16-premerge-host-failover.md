# Unified pre-merge host failover

- verified_at: 2026-12-16
- recheck_trigger: the shared adapter changes when its failure codes are emitted, or PubSub delivery guarantees change
- related_assets: `api/src/lib/superMasterVerifier.js`, `api/test/unified-premerge.test.js`, `adapters/shared/premerge.mjs`

[gRPC's retry guide](https://grpc.io/docs/guides/retry/) distinguishes a request that never reached application logic from a committed request, and caps configured retries. The [AWS Builders' Library](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) explains why a timeout is not evidence that a write did not happen.

- Use the executor only if its visible same-repository workspace reports verified push and PR capability, its GitHub probe and relevant profile have no known failure, and it is online, healthy, not draining and allowed by the member's ACL. Otherwise choose the least busy eligible host.
- Under the same review, try at most three distinct hosts. Advance only after an explicit dispatch rejection or a shared-adapter profile/PR-view failure known to occur before `gh pr merge`. Persist attempts and exclude failed hosts. An alternate uses the original request ID, head, reviewed base and any head-bound human approval.
- Do not race hosts or retry generic merge failures, GitHub conflicts, branch protection, stale content, or ambiguous delivery across hosts. A lease reclaim stays on the same host; if the prior delivery could have executed, the receipt reconciler owns the outcome.

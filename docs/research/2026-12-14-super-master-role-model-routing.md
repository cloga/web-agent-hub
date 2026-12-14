# Super Master role model routing (#58)

The Hub derives a routing intent from the existing Super Master reasoning classifier and verifier role. It does not write the session preference. Explicit turn models and locked preferences do not participate. Frozen work-order model snapshots are unchanged.

As of 2026-12-14, the pinned [SDK client](https://github.com/github/copilot-sdk/blob/v1.0.34/nodejs/src/client.ts) caches `listModels()` until disconnect. The adapter instead uses the typed `client.rpc.models.list({})` on the same client that opens the turn, before session setup and again before sending. The empty request uses the runtime's current account. This avoids the SDK cache, not necessarily every upstream cache. Worker serialization (~40), DSH display (~50), host heartbeat (50), and Hub preview (20) are not routing data.

Like [VS Code model selection](https://code.visualstudio.com/api/extension-guides/language-model) and [Kubernetes scheduling](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/), the adapter filters on requirements before preference. It requires enabled policy and matching tool, image, prompt budget, and effort evidence. A new automatic choice must have a zero multiplier and no alternate token price; an existing exact configured default or exact manual request is not a new spending choice. If qualified choices tie and there is no configured tie-breaker, it abstains. IDs, including provider namespaces, are opaque. Missing data or a changed selection after revalidation does not start a turn.

A display list, selected ID, or usage estimate is not execution or billing evidence. Only primary `assistant.usage` from the current SDK send can confirm the executed model. Classified background and compaction calls do not confirm it.

DSH exposes discovery and session model selection, not verified per-turn effort or usage through the existing adapter. DSH does not start turns requiring automatic preflight and reports an unconfirmed execution model for scoped manual turns. ACP and CLI likewise do not claim an executed model based on historical session logs.

## Verification and outstanding scope

- Red: the following focused tests failed before the routing seams existed. Green: they cover overrides, frozen intent, entitlement/cost/reasoning checks, and synthetic SDK model usage without paid model calls.
- `node --test --test-name-pattern="role model routing" api/test/super-master-reasoning.test.js adapters/copilot-worker/test/reasoning-telemetry.test.mjs`
- `node --test api/test/work-order-followup-pr2.test.js api/test/work-order-followup-pr-merge-gap.test.js` verifies the batch handoff and preserved queue binding.
- Before merge: validate the pinned runtime and account/catalog freshness; cover the single-wake, patrol, investigation, triage, and frozen work-order recovery paths; verify DSH independently. This stage is not rollout-ready.

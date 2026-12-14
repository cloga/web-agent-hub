# Super Master role model routing (#58)

The Hub derives a routing intent from the existing Super Master reasoning classifier and verifier role. It does not write the session preference. Explicit turn models and locked preferences do not participate. Frozen work-order model snapshots are unchanged.

As of 2026-12-14, the pinned [SDK client](https://github.com/github/copilot-sdk/blob/v1.0.34/nodejs/src/client.ts) caches `listModels()` until disconnect. The draft uses typed `client.rpc.models.list({})` before session setup and again before sending. The empty request uses the current account; explicit requests can take an opaque `selectionId`. The result does not attest the resolved account, freshness, or completeness, so two equal responses do not prove the same account or catch an upstream stale result. Worker serialization (~40), DSH display (~50), host heartbeat (50), and Hub preview (20) are not routing data. Recheck on SDK/runtime or Cordis discovery contract changes.

Like [VS Code model selection](https://code.visualstudio.com/api/extension-guides/language-model) and [Kubernetes scheduling](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/), the adapter filters on requirements before preference. It requires enabled policy and matching tool, image, prompt budget, and effort evidence. A new automatic choice must have a zero multiplier and no alternate token price; an existing exact configured default or exact manual request is not a new spending choice. If qualified choices tie and there is no configured tie-breaker, it abstains. IDs, including provider namespaces, are opaque. Missing data or a changed selection after revalidation does not start a turn.

A display list, selected ID, or usage estimate is not execution or billing evidence. The SDK echoes `clientTurnId` in `user.message`; the primary completion's `assistant.message.originatingMessageId` must match that user message's logical ID before its model can be reported. `assistant.usage` has no direct invocation identifier and cannot confirm the turn by arrival order. Missing correlation leaves the effective model unknown.

DSH exposes discovery and session model selection, not verified per-turn effort or usage through the existing adapter. DSH does not start turns requiring automatic preflight and reports an unconfirmed execution model for scoped manual turns. ACP and CLI likewise do not claim an executed model based on historical session logs.

Explicit Super Master choices and frozen work-order model IDs pass through without substitution by host preview or namespace stripping. SDK forwards the exact scoped ID; unverified CLI/ACP qualified routing parks instead of sending a shortened ID. DSH must finish selecting on a live agent before sending. These guards do not establish that a manual/frozen request meets the role's budget or capability floor.

## Verification and outstanding scope

- Red: the following focused tests failed before the routing seams existed. Green: they cover overrides, frozen intent, entitlement/cost/reasoning checks, and synthetic SDK model usage without paid model calls.
- `node --test --test-name-pattern="role model routing" api/test/super-master-reasoning.test.js adapters/copilot-worker/test/reasoning-telemetry.test.mjs`
- The steering regression holds the final catalog query open and revokes eligibility. The original implementation sent a steering prompt before admission; the runner now exposes steering and starts the soft wrap-up lease only at dispatch. The same test checks steering still works on an admitted turn.
- `node --test api/test/work-order-followup-pr2.test.js api/test/work-order-followup-pr-merge-gap.test.js` verifies the batch handoff and preserved queue binding.
- Before merge: validate the pinned runtime and account/catalog freshness; cover the single-wake, patrol, investigation, triage, and frozen work-order recovery paths; verify DSH independently. This stage is not rollout-ready.

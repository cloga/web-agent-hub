# Super Master role model routing (#58)

Verified at 2026-12-14 against SDK `1.0.34` (bundled runtime `1.0.112`) and DSH `dsh-v0.3.0-rc.1`. Recheck on either runtime's catalog, invocation, or request-preparation contract change. No settings, credentials, or account data are published.

## Verified seams and limits

- [Copilot SDK client](https://github.com/github/copilot-sdk/blob/v1.0.34/nodejs/src/client.ts): `listModels()` caches until disconnect. The generated SDK exposes session-local `accounts.get({ query: { kind: 'activeAccount' } })` (credential-free identity), `model.list({ skipCache: true })` (CAPI refresh), and `model.switchTo({ modelId, providerId, requireAvailable })`. The latter can defer or request compaction confirmation. A credential-free loopback probe on the installed runtime returned a catalog row with no account binding and `metadata.contextInfo` null before the first prompt, with zero provider requests. A catalog row is not entitlement, and cached context does not include a not-yet-submitted prompt. Global `client.rpc.models.list` plus matching winning IDs is insufficient.
- [DSH LLM contract](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/llm/llm/src/index.ts): `listProviders`, `listModels`, and exact route resolution expose advisory catalog, capacities, modalities and reasoning choices. `agent.model.select` accepts an explicit effort but does not validate entitlement or budgets. `PreparedLlmCall` binds adapter generation and request config, and `llm/stream` observes the immutable assembled request after submission. The token meter estimates pressure, not money. No general pre-submission entitlement, freshness, or cost attestation was verified for the pinned DSH service.
- [VS Code selection](https://code.visualstudio.com/api/extension-guides/language-model) and [Kubernetes scheduling](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/) support filter-before-preference. IDs are exact, opaque, and provider-scoped. Worker preview (~40), DSH preview (~50), heartbeat (50) and Hub preview (20) are not routing limits or eligibility evidence. A manual or configured default is not proof of approved cost. The draft's zero multiplier check is a necessary filter, not billing evidence; equal evidence does not break ties by ID or order.

## Entrance evidence and remaining gates

| Entrance | Current coverage | Not yet established |
| --- | --- | --- |
| Single wake, batch wake, patrol | Same capability intent and exact lock; no host-preview choice. The existing outbox owns delivery. A bound zero-send receipt refunds once; an ambiguous outcome retains the attempt. Patrol does not replace a turn merely because its receipt is late. | Fresh authority for resuming a parked dispatch; runtime preflight below. |
| Conversation, queue, verifier | Opaque override or role intent carried to the runner. Steer registration waits for admission. | Session-scoped account/catalog recheck and assembled capacity/authorized cost; all manual and frozen requests meeting the same hard requirements. |
| Isolated ask, patrol work, dispatch/reassignment/resume, lead triage | Existing ACLs and isolation still apply; frozen model ID is preserved where carried. | Complete entrance coverage for shared model preflight, including positive DSH execution and older-runtime refusal. |

Requested, selected, and effective remain separate. SDK `user.message.clientTurnId` binds the submitted turn to the logical message; only its primary `assistant.message.originatingMessageId` can confirm the model. Historical and delegated `assistant.usage`, selection state, and usage estimates are not proof. CLI/ACP park unverified qualified routing instead of shortening the ID. DSH execution attribution remains unconfirmed.

Regression entry points: `node --test adapters/copilot-worker/test/reasoning-telemetry.test.mjs api/test/work-order-followup*.test.js api/test/super-master-handover.test.js` and `npm run verify:fast`. Synthetic coverage is not a real entitlement or billing check. The draft is not merge- or rollout-ready.

# Super Master role model routing (#58)

The Hub derives a routing intent from the existing Super Master reasoning classifier and verifier role. It does not write the session preference. Explicit turn models and locked preferences do not participate. Frozen work-order model snapshots are unchanged.

The Copilot SDK adapter consults `CopilotClient.listModels()` before choosing an automatic model. The intended candidates are Neon for routine work and Astra for strong work. An explicitly disabled policy, missing effort capability, missing price evidence for a new selection, or a more expensive candidate disqualifies it. A routine turn falls back to the existing host default; an unavailable strong selection is reported before sending a prompt. The model catalog is not proof of execution or a bill. Only the primary SDK `assistant.usage` event during the current send can confirm the executed model. Selection or historical events are not execution evidence.

DSH exposes discovery and session model selection, not verified per-turn effort or usage through the existing adapter. DSH retains its existing selection and reports the execution model as unconfirmed for scoped turns. ACP and CLI likewise do not claim a model based on historical session logs for those turns.

## Verification and outstanding scope

- Red: the following focused tests failed before the routing seams existed. Green: they cover overrides, frozen intent, entitlement/cost/reasoning checks, and synthetic SDK model usage without paid model calls.
- `node --test --test-name-pattern="role model routing" api/test/super-master-reasoning.test.js adapters/copilot-worker/test/reasoning-telemetry.test.mjs`
- Before merge, verify the locked SDK against a real local protocol peer. Work-order routing across resumed snapshots and the existing auto-wake policy are not implemented by this stage. Do not treat this stage as rollout-ready.

# Pre-dispatch drift and prompt budgets

- verified_at: 2026-12-19
- recheck_trigger: Git workspace-discovery changes, drift policy changes, or a switch to an authoritative shared tokenizer.
- related_assets: `adapters/shared/gitRepo.mjs`, `api/src/lib/workOrderDequeueRouting.js`, `api/test/preambleBudgetRatchet.test.js`

## References and decisions

- [Orca coordinator dispatch](https://github.com/stablyai/orca/blob/7c062719c6592b6ad3b1570e0e952f683d26b633/src/main/runtime/orchestration/coordinator/dispatch/coordinator-task-dispatch.ts) rejects drift before creating a dispatch. Hub likewise filters workspace candidates before claiming a turn or consuming an execution-attempt budget.
- [Orca worker-start budgets](https://github.com/stablyai/orca/blob/7c062719c6592b6ad3b1570e0e952f683d26b633/src/shared/orchestration/workers/orchestration-worker-start-prompt-budget.ts) reserve fixed preamble bytes separately from task data. Hub tests the rendered fixed prefixes and separately tests dynamic context limits. The four UTF-8 bytes per estimated token metric is a CI comparison, not a provider limit.
- [Git rev-list](https://git-scm.com/docs/git-rev-list) defines `HEAD..ref` as commits reachable from the ref but not from HEAD. Both adapters share the local `origin/HEAD` target and do not fetch, refresh remote HEAD, or lazily fetch missing objects. Missing and shallow refs are unknown, not zero; known Git observations are as fresh as the host's local remote-tracking ref.

## Executable guardrails

- Workspaces with a known count above the default 20 are ineligible, not execution failures. `maxBaseDriftCommits` is a non-negative per-order override; `allowStaleBase: true` skips only this check. Hidden or otherwise ineligible workspaces do not become eligible. Reports without a usable count stay compatible.
- An all-drift shortlist waits without reserving a turn. Cluster drift is diagnostic and separate from `Ready`, `ToolingLimited`, and taints.
- CI exercises real local Git in both workspace collectors, heartbeat storage, queue recovery, and rendered prompt budgets; semantic golden tests cover policy, permissions and delivery instructions.

## Post-deployment evidence

`live_e2e: canary_observation`: following the cloud revision and matching DSH/Copilot bundle digests, observe eligible real repo-bound orders for up to 30 minutes. Assert a known over-limit workspace does not receive a turn, an eligible alternative can receive it or the order waits without a retry, and the same release's Chief, Project Lead and worker builders stay within CI budgets. Record only version, counts, reason and redacted receipt IDs; do not capture prompt text or manufacture a production dispatch. No eligible observation means pending, not passed.

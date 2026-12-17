# Risk tiers for code changes and factory autonomy

Verified references: 2026-12-17. Recheck when protected paths, runner permissions, or required PR checks change.

## Decision rule

`Risk Tier = max(Reversibility, Blast Radius, Meta-Control-Plane Self-Modification)`

Assign each dimension L1, L2, or L3 and take the highest. For a PR or plan with multiple actions, take the highest tier across all of them. Do not use line count, a weighted score, or an average: one line changing agent instructions, permissions, or approval logic is L3 even if Git can revert it and the rest of the change is documentation.

| Dimension | L1 | L2 | L3 |
| --- | --- | --- | --- |
| Reversibility | No durable effect or an idempotent cleanup with verified preconditions | Bounded change with a known rollback or recovery path | Irreversible, destructive, or cannot establish a safe rollback for the proposed action |
| Blast radius | Isolated documentation, tests, or a single verified hook with no downstream effect | Limited to named orders, a repo, or existing resources within known permissions and budgets | Unbounded effects, a new external commitment, or a human-only boundary (such as new cloud cost or credentials) |
| Meta-control-plane self-modification | No change to agent behavior or authority | Ordinary implementation or approved use of existing orchestration gates | Changes agent rules, permissions, approval or verification logic, or attempts to bypass those gates |

## Unified validation and autonomy matrix

| Tier | Code and PR actions | Runtime and autonomous wake actions |
| --- | --- | --- |
| L1 | **Fast Validation** for ordinary docs and unit tests. Use diff-selected local validation; current cloud CI and independent Critic still gate every PR. | **Auto.** Idempotent cleanup, such as disposing a verified-satisfied or obsolete `wake_pending` follow-up hook with no remaining dependency. |
| L2 | **Full Validation** for ordinary executable or configuration changes. Use relevant local checks, then all required cloud CI and independent Critic on the exact head. No additional owner merge approval. | **Auto under existing gates.** Dispatch, append, or reroute bounded, reversible remediation; stop a verified superseded order only where safe. Check live evidence, scope, and permissions before acting. |
| L3 | **Owner Approval + Full Validation** for protected policy/control paths or privilege escalations. The Hub waits for explicit owner approval bound to the exact head SHA in addition to the CI and Critic gates. | **Hard pause for the owner.** Do not execute or dispatch self-modification, irreversible or destructive operations, new cloud resources or cost, interactive auth or secrets, external communications, or anything bypassing CI, Critic, owner approval, or merge gates. An exception wake is never approval to self-merge or deploy directly. |

The [opt-in path policy](../../config/human-approval-paths.json) and `scripts/agent-risk-tier.mjs` determine the machine-readable PR tier. Exact owner paths take precedence over doc/test patterns; workflow diff triggers still apply, and base policy still protects removed rules. The classifier does not infer a runtime blast radius or grant action authority. At runtime, verify live GitHub and the Hub ledger before acting; if a precondition cannot be verified, leave the state unchanged and report the gap. A P0 alert establishes urgency, not permission.

## Industry references

- [AWS: One-Way and Two-Way Doors](https://aws.github.io/aws-networking-best-practices/decision-framework/) distinguishes easily reversible decisions from those requiring rebuild or migration. The Hub applies the same distinction to runtime recovery.
- [Google SRE: Canarying Releases](https://sre.google/workbook/canarying-releases/) limits change exposure before expanding a rollout. [GitHub CODEOWNERS](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) demonstrates base-branch path ownership; the Hub also checks workflow privilege changes and binds L3 approval to the head SHA.
- [Stripe Minions](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents) interleave autonomous coding with deterministic checks and CI, while leaving review to humans. The Hub likewise separates autonomous preparation from review and merge authority.
- [Anthropic: Building Effective Agents](https://www.anthropic.com/research/building-effective-agents) recommends testing autonomy in sandboxed environments and using guardrails. [OpenAI: A Practical Guide to Building Agents](https://openai.com/business/guides-and-resources/a-practical-guide-to-building-ai-agents/) describes layered guardrails and human intervention for high-risk actions. In the Hub, prompts describe the permitted scope; existing tool and merge gates remain authoritative.

## Rollout

- **Phase 1 (this PR):** Put `AGENTS.md` and the five Super Master control modules under exact-path owner protection. Allow persistent P0 [factory metamonitor](../factory-metamonitor.md) wakes to orchestrate bounded L1/L2 actions, without local edits. Other wake sources remain read-only. Retain the current [local fast validation](2026-12-13-local-ci-fast.md), required cloud jobs and [delivery Goal Gate](../delivery-goal-gate.md).
- **Phase 2 (follow-ups):** Evaluate a true L1 Fast Validation lane in cloud CI only after proving conservative routing and preserving merge gates. Align the terminology in `cloga/agent-practices/skills/spec/SKILL.md` separately.

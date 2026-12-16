# Multi-agent delivery board: benchmark and trade-offs

2026-12-15 · Refs [#202](https://github.com/cloga/web-agent-hub/issues/202)

| Reference | Takeaway for the Hub |
| --- | --- |
| [Copilot Mission Control / agent sessions](https://docs.github.com/copilot/how-tos/copilot-on-github/use-copilot-agents/manage-and-track-agents) | Monitor concurrent sessions, drill into execution logs, and review the PR separately. Use the goal or PR as the card; put work orders in its timeline. |
| Linear [Triage](https://linear.app/docs/triage) and [Releases](https://linear.app/docs/releases) | Separate decisions from routine execution, and distinguish an accepted change from a verified release. |
| [Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud) / [App Server](https://openai.com/index/unlocking-the-codex-harness/) | Keep isolated executions and durable thread history available on demand; the overview only needs structured status and links. |

**Decision:** One target, one primary stage, one column. Prefer explicit goal/Issue, then a unique same-repo PR, then visible lineage. Required approval, failed required CI, confirmed conflicts, Critic breaker, and SLA stalls outrank active sibling steps. Important completion requires P0/P1, a key flag, or a user-visible production change **and** verified goal evidence within seven days of delivery. A merge is not a deployment.

**Budget and trade-off:** One `GET /api/super-master/delivery-board` returns counts, up to 12 cards per column and cursors in at most 49,152 uncompressed UTF-8 bytes. `?column=<key>&cursor=<nextCursor>` pages one column; HTTP 409 means refresh before continuing. The endpoint checks current member/host/workspace access before grouping and does not cache responses. It reuses #157/#176's transactional Table revisions: a cold instance builds from canonical Table rows, then applies Table deltas when warm. It never reads Blob checkpoints or Blob order bodies and makes no live GitHub or LLM calls. Older Blob orders use their persisted list summary; if a row has no usable summary, the endpoint returns unavailable rather than showing false counts. No new cloud resources.

**Measured synthetic first screen** (`api/test/delivery-board.test.js`): 660 mixed-ACL orders, 66 Blob bodies and 90 visible PRs returned **43,864 UTF-8 bytes**, **12 cards per column**, and zero Blob, GitHub, and LLM calls in **one HTTP request**. Paging each column returned every expected target exactly once without rescanning the warm work-order partition. This is not a production latency claim.

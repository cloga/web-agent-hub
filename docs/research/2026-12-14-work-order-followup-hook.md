# 重点工单跟进钩子（Single Work-Order Follow-Up Hook）研究与回归记录

## 1. 背景与外部参考基准

为解决「前置重点工单 A 结束/验收通过后，无需人工新消息或打开浏览器，持久唤醒 Super Master 核对并推进后继动作 B」的需求，对照以下三项成熟工程模式：

1. **Azure Transactional Outbox Pattern**：权威状态变更与待唤醒意图必须在同一持久化边界（`store.mutateWorkOrder` 写入 `workOrder.followupHook`）落盘，防止「状态已写但回调前崩溃」导致永久漏唤醒。
2. **Kubernetes Controllers (Level-Triggered Reconciliation)**：事件回调（边沿触发）可重放、可丢失；复用既有 `roomBatchReconciler` 周期循环做低成本状态对账（水平触发），对无活跃钩子的工单零开销跳过、无事件不调用模型。
3. **GitHub Webhook Best Practices**：外部/回调数据视为不可信输入，用稳定去重键 + 并发租约 + 有界重试防重复派单，并以服务端权威条件（如 `pr_merged` 同仓指定 PR 合并证据）为唯一门禁，绝不把 `completed`、Draft、CI 绿或仅 `verified` 当作已合并。

## 2. 本仓现状差距与设计收口

- **现状差距**：`parallelVerification=true` 下 `handleVerifyWorkOrder(verified)` 仅广播 WebSocket `ROOM_WORK_ORDER`；状态写入与回调之间无持久唤醒意图；普通工单与需要后续接力的重点工单缺少显式区分。
- **核心模块**：`api/src/lib/workOrderFollowup.js`
  - **显式登记**：支持派单时通过 `dispatch_task(followup)` 或在途/已终态补登 `manage_task_followup(action="register")` / `POST /api/sessions/{sessionId}/work-orders/{workOrderId}/followup`；与 `append_task` 完全分离，未登记工单保持静默。
  - **可审计状态机**：`registered → wake_pending → enqueued → received → disposed | blocked | cancelled`，带 12 条有界 `auditTrail`。
  - **真实队列唤醒**：复用 `resolveFollowupOwnerSession`（支持压缩/换代 `nextSessionId` 链）、`withSuperMasterLease`、`recordSuperMasterDelivery(..., { registerQueueActive: true })` 与 `dispatchTurnStartReliably(..., { requireDurability: true })`，无新用户消息且浏览器关闭时仍真实产生 Super Master 新回合。
  - **严格门禁与防重**：
    - `pr_merged` 前置条件严格校验 `hasTrustedPrMergedEvidence`（同仓、`prNumber` 匹配、`merged === true`、`isDraft !== true`、`state === 'merged'` 且含 `mergeCommitSha` 或 `mergedAt`）。
    - `precondition.repo` 和合并证据的 `repo` 支持 `owner/repo`、GitHub HTTPS 和 SSH 仓库地址，按小写 `owner/repo` 比较。省略前者可继承工单仓库；无效或跨仓地址明确拒绝，不回退。
    - 后继派单通过 `dispatch_task(followupOf)` 原子关联并基于 `followupId` 去重，重复派单为零。
    - `#33 leadTriage` 活跃或 `hasLeadTriageHandbackIntent` 待回交时自动退让，绝不双唤醒。
    - 15 分钟漏接/已收到未处置检查（`FOLLOWUP_MISSED_CHECK_MS`）与 60 秒短窗口合并（`FOLLOWUP_COALESCE_WINDOW_MS`），最多 3 次有界重试（`MAX_FOLLOWUP_WAKE_ATTEMPTS`），耗尽转 `blocked` 明确保留未解决，不刷屏、不重置返工或分诊预算。

## 3. 可执行回归命令

```bash
# API 单元与合成 A->B 无浏览器端到端回归
node api/test/work-order-followup.test.js
node api/test/work-order-followup-pr2.test.js

# DSH 插件构建与契约验证
npm run build:dsh
node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs

# 仓规分层本地快速验证
npm run verify:fast
```

## 4. PR2 自主推进增强：基准差距与边界收口

对照 **GitHub `copilot-sdk-workshop` 08-model-selection**、**Azure Scheduler Agent Supervisor** 与 **Kubernetes Controllers**：

1. **轻量 `wakeOnTerminal`（默认 `false`）**：在 `dispatch_task` 与 `POST /work-orders` / `POST /followup` 提供单布尔入口，复用 PR1 持久登记、取消、查询与真实回合回执，不授新权；普通未登记工单保持静默；内部处理隐藏不刷屏，全部完成仅 1 句里程碑，红点仅限全部完成或真实 L3 且尊重静默偏好。
2. **60 秒固定有界合批窗口（`FOLLOWUP_BATCH_WINDOW_MS = 60_000`）**：`api/src/lib/workOrderFollowupBatch.js` 按 `(ownerMemberId, ownerSuperMasterSessionId, projectRepo, toolScope)` 严格隔离合批，截止时间锚定首批到达时间防止饥饿；5~6 张并发同域工单仅唤醒一次且逐项可追踪清账；真实 L3 人工边界与 `#31` 总账波次走紧急旁路零延迟。
3. **仅自动唤醒的合规模型路由（`resolveAutoWakeModelRouting`）**：不修改主对话模型；低风险优先 `gemini-4-neon`。高风险优先 live 目录中已支持的强模型，尊重已知强模型的会话偏好；只有弱模型或空 live 目录时保持待核或合规改派。显式模型锁只接受 live 确认。若原宿主在线并确认支持只读 SDK、但尚无 live 目录，未锁模跟进可沿用宿主 SDK 默认值，不将静态目录当作授权、不发送模型覆盖；按 `OK_HIGH_RISK_SDK_DEFAULT` 记录原因，`confirmedModel` 留空。DSH 未确认只读 Super Master SDK 时不走该默认路径。人工审批与只读派发门禁不变。
4. **供另单 15 分钟无模型巡检复用的入口（`detectAndRedeliverMissedFollowups`）**：不新建定时器，复用共享原单/轮次键（`originRoundKey`）、共用 3 次无进展补发上限与 30 分钟冷却（`FOLLOWUP_REDELIVERY_COOLDOWN_MS`）。

Execution receipts (including the final append) and liveness reconciliation mark eligible `terminal` hooks `wake_pending` at settlement, without waiting for verification. Direct and urgent batch wakes dispatch immediately; normal batches keep the existing coalescing window. A later verdict does not rearm the same terminal hook. Read-only `review` deliveries do not start a second verifier and are not marked `verified`; `verified` and `pr_merged` follow-ups still require their own evidence.

The [Copilot SDK model catalog contract](https://github.com/microsoft/copilot-sdk/blob/main/nodejs/README.md#model-provider-metadata)
was rechecked on 2026-12-18. Recheck if the heartbeat catalog source or SDK default-model behavior changes.

On Azure Static Web Apps Managed API, authenticated host heartbeats drive the same room and work-order sweep as the timer on timer-capable deployments. Each heartbeat gives scanning up to 4.5 seconds, ending no later than five seconds from request entry, and skips it when less than 500 ms remains. The sweep cancels its I/O at that deadline and waits up to one more second to save its checkpoint. The heartbeat then counts up to 50 live queue rows using Table metadata only, stopping at eight seconds from request entry and returning the rows already confirmed. Expired rows are skipped, not deleted, on the heartbeat path.

The shared lease row stores room/work-order keys, pending follow-up references and slow-page backoff. On resume, checkpointed wakes are reconciled before the stalled room is retried. Two deadlines at the same room stage and cursor (including summary history reads) defer that room for at least two minutes and advance the main scan. The deferred room is retried after backoff, even across cold instances. Each checkpointed follow-up reread has at most 500 ms; readable siblings can wake without waiting for the next sweep. Sweep-driven handover and native checkpoint preparation use only the authorized follow-up bucket, never a team-wide work-order history scan. If the flush exhausts the sweep deadline, its stalled rooms enter cooldown immediately while untouched groups can resume. The stalled hooks remain discoverable from durable state. A completed pass restores the one-minute throttle. Follow-ups still use the 60-second window, redelivery limits, and bounded sets of up to 16 coalesced references.

Normal batch completion, batch timeout and summary failover write a deterministic summary turn ID and pending dispatch intent with the room state. Recovery pins the destination and replays the same fenced queue entry after an interruption. A same-fence entry older than the 15-minute TTL is requeued if it has no ACK; an explicit ACK settles the intent without another push. The summary response deadline begins once a live enqueue or ACK is confirmed; live push remains optional because the host can poll the durable queue.

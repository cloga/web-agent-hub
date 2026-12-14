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
    - 后继派单通过 `dispatch_task(followupOf)` 原子关联并基于 `followupId` 去重，重复派单为零。
    - `#33 leadTriage` 活跃或 `hasLeadTriageHandbackIntent` 待回交时自动退让，绝不双唤醒。
    - 15 分钟漏接/已收到未处置检查（`FOLLOWUP_MISSED_CHECK_MS`）与 60 秒短窗口合并（`FOLLOWUP_COALESCE_WINDOW_MS`），最多 3 次有界重试（`MAX_FOLLOWUP_WAKE_ATTEMPTS`），耗尽转 `blocked` 明确保留未解决，不刷屏、不重置返工或分诊预算。

## 3. 可执行回归命令

```bash
# API 单元与合成 A->B 无浏览器端到端回归
node api/test/work-order-followup.test.js

# DSH 插件构建与契约验证
npm run build:dsh
node adapters/dsh-plugin/scripts/verify-dsh-contract.mjs

# 仓规分层本地快速验证
npm run verify:fast
```

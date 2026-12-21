# RFC: Migrate Stateless Control-Plane Sweeps to Azure Durable Functions

Tracks **#640**.

## Problem

Over 302 commits on `cloga/web-agent-hub`, 35.1% (106) were `fix` commits, with the largest concentration in control-plane wake/recovery/queue/reconciliation (35 fixes) and verifier/Critic/merge/L3 patrol loops (45 fixes). The root cause is hand-building durable orchestration on top of stateless Azure SWA Managed Functions + Azure Table Storage + heartbeat-piggybacked sweeps (`workOrderFollowup.js`, `roomBatchReconciler.js`, `dueWorkOrderSweep/`, `workOrderMergeReconciliation.js`).

## Proposed Target Architecture

- **Engine**: Standalone **Azure Functions Flex Consumption** app paired with **Durable Task Scheduler (Consumption tier)** (~$5–$15/month at our 50K–150K actions/month scale, well inside the $150/month Visual Studio Enterprise Azure credit).
- **Separation of Planes**:
  - **Interactive plane** (1:1 chat, live WebSocket deltas via Web PubSub `Free_F1`, approval UI): stays low-latency and isolated from factory throughput.
  - **Factory workflow plane** (work-order lifecycle, follow-up batching, CI/Critic waiting, L3 human decision signals, merge reconciliation, post-merge deployment proof): runs as explicit Durable Orchestrations with single-writer event history, durable timers, and external event signals (`waitForExternalEvent`).

## Phased Rollout

1. **Phase 1 — Infrastructure & Single Work-Order Orchestration**:
   - Provision standalone Flex Consumption Function App + Durable Task Scheduler (Consumption) via Bicep alongside existing SWA.
   - Implement `WorkOrderLifecycleOrchestrator`: `dispatch -> await worker receipt -> await CI/Critic -> (optional L3 signal) -> deterministic merge -> deploy proof`.
2. **Phase 2 — Follow-Up Batching & Merge Reconciliation**:
   - Replace `workOrderFollowupBatch.js` 60s window and `workOrderMergeReconciliation.js` minute sweeps with durable timers and entity-scoped signals.
   - Stop piggybacking room/work-order sweeps onto host heartbeat HTTP requests.
3. **Phase 3 — Decommission Legacy Sweeps**:
   - Remove `dueWorkOrderSweep/`, `roomBatchReconciler.js` lease/cursor/backoff boilerplate, and legacy Table Storage sweep state after shadow-mode parity is verified.

## Non-Goals

- Do not upgrade to Functions Premium EP1 (~$158/month) or DTS Dedicated CUs.
- Do not couple ordinary 1:1 direct chat latency to Durable Orchestrations.

# Spec: Generic Edge Device Base (Relay Routing, Multi-Class OTA & Capability Registry)

- **status**: `draft` (awaiting owner approval before implementation)
- **created_at**: `2026-12-30`
- **parent_playbook**: `docs/research/2026-12-30-edge-device-integration-playbook.md`
- **scope**: Step 1 of Edge Device generalization — decouple `api/` device routing, OTA manifest dispatch, command/capability validation, and 24h availability/anomaly tracking from StackChan-only hardcoding so `stackchan`, `camera`, and upcoming `mobile_robot` (smart car) share one control-plane contract without breaking existing StackChan hardware.

---

## 1. Goal & Success Criteria

1. **Kind-Agnostic Relay Routing**:
   - `selectEdgeRelayTarget({ devices, deviceKind, ... })` selects LAN-first (dual-factor egress IP + `/24` subnet match) with public/tunnel fallback for any registered `deviceKind` (`stackchan`, `camera`, `mobile_robot`), while preserving `selectStackChanRelayTarget(...)` as a backward-compatible alias (`deviceKind = 'stackchan'`).
   - Relay role projection (`isEdgeRelayDevice`) and logical device projection work for any relay-backed `deviceKind`, not only `isStackChanKind`.
2. **Multi-Class OTA Manifest Dispatch**:
   - `POST /api/devices/ota` accepts optional `device_class` (default `'stackchan'`), `board`, and `channel` (`stable` | `canary`), returning `{ websocket, lan_ota_url, server_time, firmware: { version, url, sha256?, force? }, routing }`.
   - Existing StackChan firmware (sending no `device_class` / `board`) receives byte-for-byte compatible responses (`HUB_STACKCHAN_*` env vars remain fallback SSOT).
   - Non-StackChan classes resolve firmware metadata from structured `HUB_EDGE_OTA_MANIFESTS_JSON` (or LAN relay `cachedFirmware` keyed by `deviceClass/board`) with mandatory `sha256` validation when a binary URL is served.
3. **Capability-Driven Command Registry & Health Ledger**:
   - Split commands into **Core Envelope** (`bind_session`, `bind_compute`, `get_diagnostics`, `trigger_update`, `set_relay_mode`) and **Per-Kind Capabilities** (`stackchan`, `camera`, `mobile_robot`) registered in one declarative table (`deviceCapabilities.js`).
   - `camera` and `mobile_robot` heartbeats automatically populate `deviceAvailability.js` (24h network-vs-crash attribution) and `deviceHealthProjection.js` (RSSI, battery/power, temperature/heap, `reset_reason`), and emit upgrade/crash anomalies via generalized `deviceHeartbeatAnomalies.js`.
   - `mobile_robot` command sanitization enforces hard safety bounds (`maxVelocity`, `maxDurationMs`, `watchdogTimeoutMs <= 500`, `minBatteryPct`) at the API boundary before enqueueing.
4. **Post-Merge `live_e2e` Verification**:
   - **Target**: Production Hub `POST /api/devices/ota` + `GET /api/devices` + live StackChan & Camera heartbeats within 30 minutes of SWA deploy.
   - **Assertions**:
     - Legacy StackChan OTA request (no `device_class`) returns `200` with valid `websocket.url`, `lan_ota_url`, and `routing.tier`.
     - Synthetic `device_class=camera` / `device_class=mobile_robot` OTA probe with valid token returns expected manifest/routing without affecting StackChan relay selection.
     - Existing StackChan robot remains online with zero forced WebSocket disconnect across deploy.

---

## 2. Non-Goals & Boundaries

- **No StackChan firmware or C++ changes** in Step 1 (existing ESP32 firmware keeps calling `/api/devices/ota` unchanged).
- **No `adapters/stackchan-gateway` runtime extraction (`edge-relay-core` package split)** in Step 1; adapter-side extraction is deferred to Step 1b/Step 2 once API contracts stabilize.
- **No Web UI redesign** in Step 1 (existing 4-tab `web/device-control.js` stays unchanged; new kinds appear cleanly via existing logical device list).
- **No real mobile robot hardware adapter** in Step 1 (only API-level capability schema, safety-bound sanitizer, and OTA/routing support).
- **No breaking changes** to `devices` storage schema or existing `HUB_STACKCHAN_*` environment variables.

---

## 3. Target Files & Blast Radius

Implement as **3 small, independently mergeable PR slices** (all new/touched files strictly `<= 800` lines; new modules `<= 400` lines; no upward imports from `api/src/lib/` to `api/src/functions/`):

| Slice | Target Files | Action & Boundary |
| --- | --- | --- |
| **Slice A — Capability Registry & Sanitizer** | `api/src/lib/deviceCapabilities.js` *(new, <= 250 lines)*<br>`api/src/lib/deviceRegistry.js` *(800 lines → net shrink <= 780 via extraction)*<br>`api/src/lib/deviceCommandSanitizer.js` *(310 lines → <= 380)*<br>`api/test/devices.test.js` | Declarative core + per-kind capability registry (`stackchan`, `camera`, `mobile_robot`), including `mobile_robot` motion hard-limit sanitization. Extract command/policy constants out of `deviceRegistry.js` to stay under the `800`-line hard cap; keep `ALLOWED_DEVICE_COMMANDS` exported as union for backwards compatibility. |
| **Slice B — Generic Relay Routing & Multi-Class OTA** | `api/src/lib/deviceOtaRouter.js` *(585 lines → <= 660)*<br>`api/src/lib/deviceRelayProjection.js` *(796 lines → net-neutral <= 796)*<br>`api/src/functions/devices.js` *(440 lines → <= 480)*<br>`api/test/device-ota-router.test.js` | Generalize `isStackChanDevice`/`isStackChanRelayDevice` to kind-scoped relay selection (keep `deviceRelayProjection.js` net-neutral or extract helpers into `deviceCapabilities.js` to stay `<= 800`); add `(device_class, board, channel)` OTA resolution with `sha256` validation and StackChan default fallback. |
| **Slice C — Generic Health & Availability Ledger** | `api/src/lib/deviceHeartbeatAnomalies.js`<br>`api/src/lib/deviceAvailability.js` *(553 lines → <= 600)*<br>`adapters/camera-device/src/index.mjs` *(272 lines → <= 310)*<br>`api/test/device-heartbeat-anomaly.test.js`<br>`api/test/device-availability.test.js` | Remove `isStackChanKind` gate on availability/update anomaly emission so `camera` and `mobile_robot` enter the 24h ledger; enrich `camera-device` heartbeat with `startedAt` and health fields. |

---

## 4. Risk Tier & Failure Modes

- **Opt-In Risk Tier**: **L2** for Slices A & C (bounded, reversible Two-Way Door API/adapter work; requires full Cloud PR CI + Critic `VERDICT: PASS`); **L3 under `/spec` gate** for **Slice B** if touching `/api/devices/ota` auth/routing contract (reduces to safe Two-Way Door via expand-contract: legacy StackChan path stays default fallback, rollback is single revert commit with zero data migration).
- **Concrete Failure Modes & Mitigations**:
  1. **Cross-kind relay hijacking**: A `camera` relay accidentally selected for a `stackchan` OTA request. *Mitigation*: `selectEdgeRelayTarget` strictly filters candidates by matching `deviceKind` (or explicit `supportedKinds`), never cross-matching by default.
  2. **Legacy StackChan firmware OTA regression**: Firmware omits `device_class`/`board` or expects exact JSON keys. *Mitigation*: Default `device_class = 'stackchan'` when absent; golden fixture test locks legacy response shape.
  3. **Unsafe mobile robot command passthrough**: Missing or huge `durationMs` / `velocity` / `watchdogTimeoutMs` queued to chassis. *Mitigation*: API sanitizer rejects missing bounds or out-of-range values with `400` before persistence (defense-in-depth alongside MCU firmware dead-man's switch).
  4. **Availability anomaly noise from camera restarts**: `camera-device` lacks `startedAt` or `relayLifecycle` on first rollout. *Mitigation*: Preserve existing `network_or_sleep` default attribution when `startedAt` is absent; only emit crash anomaly when `startedAt` advances unexpectedly without `hot_update`.

---

## 5. Red -> Green Verification Plan

Write failing tests **first** (observe Red) before editing production logic in each slice:

1. **Slice A (Red -> Green)**:
   - *Red*: Add tests in `api/test/devices.test.js` asserting: (a) `camera` device rejects StackChan-only `move_head` command with `400`; (b) `mobile_robot` rejects `drive` missing `watchdogTimeoutMs` or exceeding `500ms` / max velocity; (c) valid `mobile_robot` `drive` and `stop` pass sanitization.
   - *Green*: `node --test api/test/devices.test.js` + `npm run verify:fast`.
2. **Slice B (Red -> Green)**:
   - *Red*: Add tests in `api/test/device-ota-router.test.js` asserting: (a) legacy StackChan OTA call (no `device_class`) matches golden response; (b) `device_class=camera` selects only online `camera` relay and never a `stackchan` relay; (c) `device_class=mobile_robot` with `board=esp32s3-car` resolves manifest URL + `sha256` from `HUB_EDGE_OTA_MANIFESTS_JSON` and rejects malformed `sha256`.
   - *Green*: `node --test api/test/device-ota-router.test.js api/test/devices.test.js` + `npm run verify:fast`.
3. **Slice C (Red -> Green)**:
   - *Red*: Add tests in `api/test/device-heartbeat-anomaly.test.js` and `api/test/device-availability.test.js` asserting `camera` / `mobile_robot` heartbeats record 24h availability and emit upgrade-failure anomalies without being filtered out by `isStackChanKind`.
   - *Green*: `node --test api/test/device-heartbeat-anomaly.test.js api/test/device-availability.test.js adapters/camera-device/test/camera-device.test.mjs` + `npm run verify:fast`.
4. **Pre-Merge Gate (All Slices)**:
   - `node scripts/agent-risk-tier.mjs --base origin/main --json` + Cloud PR CI 5/5 green + independent read-only Critic `VERDICT: PASS`.

---

## 6. Open Decisions

1. **OTA Manifest Storage Source**:
   - **Recommended Default**: Start with env-driven JSON (`HUB_EDGE_OTA_MANIFESTS_JSON`) + LAN relay `cachedFirmware` (zero new Azure Table/Blob infra, instant rollback). Upgrade to Blob-backed signed manifest only when managing `>= 3` hardware boards.
2. **Shared LAN Relay Host vs. Per-Kind Relay Process**:
   - **Recommended Default**: Allow a single LAN relay record to advertise `supportedKinds: ['stackchan', 'camera', ...]` in `deviceOtaRouter.js` while keeping separate systemd services (`stackchan-gateway`, `camera-device`) cleanly supported by default.
3. **Approval Gate for `mobile_robot` Motion Commands**:
   - **Recommended Default**: `stop` / `dock` allowed immediately from read-only front desk; bounded `drive` / `patrol` requires explicit human approval (`handoff_to_chief` / Decision Inbox) unless invoked from an authorized direct-control session.

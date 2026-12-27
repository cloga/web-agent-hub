# Cloud Capability Broker — Architecture & Evolution Blueprint

- verified_at: 2026-12-27
- status: active (v1 Speech implemented)
- tracks: `#884`
- related_assets: `api/src/lib/speechBroker.js`, `api/src/functions/speech.js`, `adapters/stackchan-gateway/src/speech.mjs`
- recheck_trigger: Adding a new brokered capability domain (v2+), changing dual-mode auth/token contracts, or revising Hub/Edge trust boundaries.

Web Agent Hub coordinates heterogeneous edge hosts (Copilot CLI workers, DSH Desktop plugins, LAN hardware gateways) alongside browser/PWA clients. Distributing personal cloud API keys (speech, image generation, search) across every edge machine creates secret sprawl, inconsistent provider failover, and unmeasured spend. The **Cloud Capability Broker** centralizes stateless, usage-metered personal cloud APIs behind Hub-authenticated contracts while keeping local compute, enterprise identities, and LAN hardware strictly on the edge.

---

## 1. Hub vs. Edge Boundary (4 Hard Rules)

Every capability must be placed using four non-negotiable boundary rules:

1. **Centralize stateless, low-privilege, usage-metered personal cloud APIs in the Hub.**
   Capabilities backed by personal/subscription API keys with no local filesystem or enterprise-tenant dependency belong in the Hub broker: Speech TTS/STT, multimodal image/video generation, managed web search, cross-host notifications, and shared vector memory embeddings.
2. **Keep local workspace, code, build, and compute on Edge Hosts.**
   Interactive coding agents (`copilot-worker`, DSH Desktop), Git repositories, compilers, test runners, and local file manipulation remain on edge hosts close to source trees and CPU/GPU resources.
3. **Keep enterprise compliance, device-trust, and multi-identity isolation on Edge Hosts.**
   Credentials bound to corporate conditional access, device compliance, or separate GitHub/cloud identities (for example EMU `gh` profiles and corporate `az` sessions) must never be uploaded to or proxied through the shared personal Hub.
4. **Keep high-blast-radius write CLIs and LAN hardware gateways on Edge Hosts.**
   Destructive infrastructure/deployment CLIs and local-network hardware bridges (such as `stackchan-gateway` talking to ESP32/LAN audio devices) stay on the edge; they call the Hub only for stateless cloud synthesis/recognition or short-lived tokens.

| Plane | Owns | Never Owns |
| --- | --- | --- |
| **Hub (Cloud Broker)** | Personal cloud API keys, provider abstraction, failover, STS token issuance, usage/quota telemetry | Local source trees, corporate/EMU identities, LAN hardware I/O, high-blast-radius write CLIs |
| **Edge Host / Gateway** | Local code/build execution, Copilot CLI / DSH / Git, enterprise auth isolation, LAN hardware (`stackchan-gateway`) | Long-lived personal cloud master keys for brokered capabilities |

### 1.1 Why Copilot CLI, GitHub CLI (`gh`), and Azure CLI (`az`) Stay on Edge Hosts

Centralizing speech, image generation, or web search in the Hub does **not** mean developer CLIs should move to the Hub. Four concrete constraints keep `copilot`, `git`/`gh`, and `az` on edge hosts:

1. **Tight local workspace, toolchain, and compute loop (`copilot`, `git`).**
   Coding agents derive their value from a tight local loop (`read files -> edit -> run compilers/tests/Playwright/long compute -> git push`) backed by local disks, toolchains, and host CPU/RAM. The Hub runs on stateless Azure Functions / Static Web Apps with neither persistent dev workspaces nor support for 30-minute test/backtest runs.
2. **Enterprise compliance and trust-domain isolation (EMU `gh`, corporate `az`).**
   Users frequently operate both personal and enterprise-managed (EMU) or corporate cloud accounts across different machines. Corporate tenants enforce managed-device trust (Conditional Access), private networks/VPN, and interactive MFA—controls a shared personal Hub cannot satisfy and credentials it must never hold.
3. **Permission blast radius (`az`, `gh` write scopes vs. stateless metered APIs).**
   `az` and `gh` carry destructive write capabilities (deleting cloud resources, pushing code, altering repository settings). Scoping them to individual edge hosts—paired with per-host bindings and human approval gates—ensures a Hub-side compromise cannot pivot directly into cloud subscriptions or repositories. By contrast, speech/image/search APIs are low-privilege, stateless, and spend-bounded.
4. **Interactive subscription licensing (`copilot` CLI).**
   Copilot CLI is bound to an interactive user or enterprise subscription login rather than a shareable static API key suitable for multi-client proxying.

> **Scoped future exception:** Lightweight, low-privilege operations on personal public repositories (for example read-only issue/PR lookup or status comments) may optionally be brokered in the Hub via a narrowly scoped GitHub App. Any operation requiring a local checkout, corporate/EMU identity, or high-privilege write access remains strictly on edge hosts.

---

## 2. Dual Access Modes

The broker exposes two complementary access patterns so callers trade off simplicity/failover against raw streaming latency without ever holding master keys.

### Mode A — Hub Proxy (`POST /api/<capability>/*`)

Clients send normalized requests to the Hub (for example `POST /api/speech/tts`, `POST /api/speech/stt`), and the Hub executes upstream calls on their behalf.

- **Zero secrets on edge or browser:** Master keys never leave the Hub runtime.
- **Provider abstraction & ordered fallback:** Callers target a stable Hub contract while the Hub routes across configured providers (e.g., Azure Speech -> Volcengine) and fails over automatically on transient upstream errors.
- **Centralized governance:** Rate limiting, payload validation, and structured telemetry execute in one place before any billed upstream call occurs.

### Mode B — Short-Lived Token (`POST /api/speech/token`)

For latency-sensitive streaming (such as continuous microphone STT or low-latency voice duplexing from an edge gateway or browser), the Hub exchanges its master subscription key for a **10-minute STS token** (e.g., Azure Speech `issueToken`) scoped to a validated regional endpoint.

- **Direct regional streaming:** The caller connects directly to the regional cloud endpoint, avoiding an extra Hub media hop and Azure Functions payload/streaming limits.
- **Bounded blast radius:** Compromised or leaked tokens expire automatically within 10 minutes and cannot manage billing, rotate keys, or access other capabilities.

| Dimension | Mode A: Hub Proxy | Mode B: Short-Lived Token |
| --- | --- | --- |
| **Endpoint shape** | `POST /api/<capability>/*` | `POST /api/speech/token` |
| **Best for** | Turn-based TTS/STT, media generation, search, web/mobile clients | Real-time streaming STT/TTS, low-latency LAN voice gateways |
| **Provider failover** | Transparent in Hub (ordered fallback) | Caller-managed (token bound to one provider/region) |
| **Secret exposure** | Zero on caller | Ephemeral 10-minute STS token only (never master key) |

---

## 3. Capability Roadmap

| Phase | Status | Capabilities & Contracts | Primary Consumers & Notes |
| --- | --- | --- | --- |
| **v1** | **Implemented** | `speech.tts`, `speech.stt`, `speech.token`, `speech.capabilities` (`GET /api/speech/capabilities`, `POST /api/speech/tts`, `POST /api/speech/stt`, `POST /api/speech/token`) | Azure Speech + Volcengine dual-provider with automatic failover; consumed by `stackchan-gateway`, Werewolf voice/moderator flows, and Web/mobile PWA. |
| **v2** | Planned | Multimodal media generation (`image.generate`, `vision.ocr`) | Companion Stage visuals, slide assets, and browser games; Mode A proxy with strict output size and content-type bounds. |
| **v3** | Planned | Managed web search & safe fetch (`search.web`), cross-host notifications, and shared memory embeddings | Research agents, Chief/worker coordination, and cross-host semantic memory without per-host search/embedding keys. |
| **v4** | Planned | Centralized capability usage ledger & quota guardrails | Integrates per-capability, per-provider, and per-caller accounting directly with Hub Telemetry (`api/src/functions/telemetryLedger.js` / cost telemetry) for soft/hard spend caps. |

---

## 4. Security & Privacy Invariants

All brokered capabilities (v1 Speech and future v2–v4 domains) must preserve these invariants:

1. **Zero-Secret Edge:** Provider master keys live exclusively in Hub Azure App Settings or Azure Key Vault references. Discovery endpoints (`GET /api/speech/capabilities`) report only non-sensitive metadata (configured provider names, supported modes/voices/regions), and error responses must sanitize upstream bodies so keys, headers, or raw auth tokens are never echoed.
2. **Unified Hub Authentication:** Every broker route requires existing Hub authentication—either a signed-in member session (`authenticateMemberRequest`) or a registered edge host credential (`authenticateHostRequestAsync` in `api/src/lib/auth.js`). Unauthenticated anonymous access is forbidden.
3. **Strict Input Bounds & SSRF-Safe Endpoint Validation:** Enforce hard caps on text length, audio/file byte size, and request timeouts before calling upstream APIs. Region and endpoint parameters must be validated against strict allowlists/formats (alphanumeric region slugs or static provider host templates)—never accept arbitrary caller-supplied upstream URLs.
4. **No Raw Media or Prompt Persistence in Telemetry:** Operational logs and telemetry records may store capability name, provider, latency, status/error class, and byte/character counts, but must never persist raw audio buffers, transcripts, SSML/text bodies, or image prompts.

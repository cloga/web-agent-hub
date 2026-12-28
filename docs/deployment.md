# Deployment & Customization Guide

This guide separates **Part A: Generic Open-Source Deployment** (works on any blank Azure Subscription) from **Part B: Optional Customizations** (custom domains, multi-member/family setup, large-file HTTPS Blob proxy).

For a concise, non-interactive runbook aimed at AI Agents, see [`SETUP_BY_AGENT.md`](../SETUP_BY_AGENT.md).

---

## Part A: Generic Open-Source Deployment

### Private Deploy Repository Contract

Check out the engine at an approved tag resolved to an immutable SHA, or use the SHA directly. Run engine CI without deployment credentials. From the private deployment checkout use a trusted `main` push or dispatch to build the Web/API and adapter release bundles, then generate the SWA config, deploy, and probe the configured public URL. Never deploy fork PRs or use hosted credentials on a PR job.

To trigger private deployments automatically as soon as `main` CI turns green (without polling or scheduled LLM sessions), [`.github/workflows/dispatch-deploy.yml`](../.github/workflows/dispatch-deploy.yml) listens for completed `CI` `workflow_run` events on `main` and dispatches `deploy-swa.yml` when the optional `DEPLOY_DISPATCH_TOKEN` secret is configured (a fine-grained PAT scoped strictly to the private deploy repository with `Actions: Read and write` and optional `Variables: Read` for `HUB_AUTO_DEPLOY_PAUSED`). When `DEPLOY_DISPATCH_TOKEN` is unset, the workflow safely no-ops.

| Scope | Setting | Contract |
|---|---|---|
| Deploy job | `AZURE_STATIC_WEB_APPS_API_TOKEN` | Secret; only pass it to the SWA CLI deployment step as `SWA_CLI_DEPLOYMENT_TOKEN`. |
| Deploy job | `HUB_DEPLOY_URL` | Required public HTTPS origin, e.g. `https://hub.example.com`; also the post-deploy probe target. |
| Deploy job | `HUB_DEPLOY_CONNECT_ORIGINS_JSON` | Required non-empty JSON array of exact HTTPS origins for additional browser connections, e.g. `["https://files.example.com"]` for the origin of `HUB_BLOB_PUBLIC_BASE_URL`. |
| Deploy job | `HUB_DEPLOY_FRAME_ANCESTORS_JSON` | Required non-empty JSON array of exact HTTPS embed parent origins, e.g. `["https://portal.example.com"]`. Keep it aligned with `HUB_EMBED_SITES_JSON`. |
| SWA API settings | `HUB_STORAGE_CONNECTION_STRING`, `WEB_PUBSUB_CONNECTION_STRING`, `HUB_SESSION_SECRET` | Required secrets. Use a randomly generated session secret; use durable Table/Blob storage. Never enable `HUB_ALLOW_DEV_DEFAULTS`. |
| SWA API settings | `HUB_PUBLIC_URL`, `HUB_WEBAUTHN_ORIGIN`, `HUB_WEBAUTHN_RP_ID` | Set the canonical HTTPS origin; override the passkey origin/RP only intentionally. Preserve the existing passkey RP on upgrade and use the registered origin to sign in. |
| SWA API settings | `HUB_OWNER_GITHUB_LOGIN`, `HUB_TRUST_SWA_PRINCIPAL` | When using GitHub owner sign-in, provision both settings (`HUB_TRUST_SWA_PRINCIPAL=1`) **before rollout** and expose the API only via the managed SWA gateway. Do not opt in for a directly reachable or separately proxied Functions endpoint: header roles are not a signature. |
| SWA API settings | `HUB_REPO_SLUG`, `HUB_ONBOARDING_DOC_URL`, `HUB_PRESET_TOOLKITS_JSON`, `HUB_EMBED_SITES_JSON`, `HUB_BLOB_PUBLIC_BASE_URL` | Optional per-instance onboarding, toolkit catalog, embeds, and file forwarding. Use an absolute HTTPS onboarding URL or a repository slug; without either, the admin link stays hidden. No preset toolkits are installed by default. See [the full settings example](../.env.example). |

Set all three `HUB_DEPLOY_*` GitHub repository variables before merging a change that triggers the instance deployment. Copy the current production origins; do not use placeholder values. The preflight in [`deploy-swa.yml`](../.github/workflows/deploy-swa.yml) stops before upload if a variable is missing, an allowlist is empty, a value is invalid, or a referenced local CSS/JS file is missing. Run `node scripts/configure-swa-deployment.mjs` in a fresh deployment checkout *before* upload; the generated `web/staticwebapp.config.json` and the `?v=` stamps in `web/index.html` are deploy output, not source. `--out <config>` leaves source HTML untouched; add `--html-out <staged-index>` to stamp a separate upload directory, as the bootstrap script does. After upload, run `node scripts/verify-post-deploy-ux.mjs --url "$HUB_DEPLOY_URL"` plus a real owner sign-in and existing passkey check. `/api/health` is a configuration check, not a live check of storage credentials.

For the in-place private `main` transition, provision the three GitHub Actions variables from the current deployment and confirm the SWA auth/origin settings above before merging. Before any later visibility change, move deployment variables and the deployment secret into the private deploy repository and remove its self-hosted runner access from the engine repository. Never rely on a condition in an engine workflow to secure a runner from a new workflow authored in a PR.

The in-place workflow requires a reachable DSH release manifest at the configured production origin. It carries forward the checksum-verified bundle and shell tarballs byte for byte only when the local version, `minShellVersion`, and `bundle.bin` SHA-256 match; the manifest then records the checkout that reproduced that bundle. A mismatch builds new assets, except a version downgrade or corrupted assets during reuse stops the workflow before upload. Use the generic provisioning steps below for a first deployment with no prior assets.

Adapter identity contract (verified 2026-12-16; revisit if the bundle format, compression, or heartbeat schema changes): following [Reproducible Builds](https://reproducible-builds.org/docs/definition/) and the [OCI descriptor spec](https://specs.opencontainers.org/image-spec/descriptor/), the release builders and production API stamp derive the SHA-256 from the same canonical artifact bytes, not from commit, timestamp, or a semver counter. Ordinary adapter PRs do not bump semver; explicit releases and DSH thin-shell `minShellVersion` changes do. The guardrails retain the no-downgrade comparison against `REPO_GUARDRAILS_BASE` or the merge base with `origin/main`. Delivery reporting distinguishes **merged**, **deployed** (manifest ancestry and digest), and **host updated** (online digest convergence, or a real semver advance for legacy hosts). Same-version hosts still running a pre-digest baseline updater may need a one-time refresh.

Independent release manifest verification (`scripts/verify-release-manifest.mjs`): run `npm run verify:release-manifest` against either a staged local release directory before upload or a live HTTPS deployment after upload to fail-closed verify manifest JSON schema, semver alignment with adapter `package.json` and `RECOMMENDED_ADAPTER_VERSIONS` in `api/src/lib/hostUpdates.js`, `dsh.minShellVersion` in `adapters/dsh-plugin/package.json`, HTTP 200 delivery (rejecting non-HTTPS redirects), and exact byte-length and SHA-256 digests for every declared bundle and shell tarball:

```bash
# Pre-deploy staged directory check (expects <dir>/copilot-worker and <dir>/dsh-plugin):
npm run verify:release-manifest -- --local-dir web/releases

# Post-deploy remote HTTPS check (also reads HUB_URL; add --json for CI pipelines):
npm run verify:release-manifest -- --hub https://hub.example.com --json
```

#### Verified boundary (2026-12-13)

[GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use) → use read-only checkout without retained credentials in PR CI. [SWA routing](https://learn.microsoft.com/en-us/azure/static-web-apps/configuration) → generate scoped headers before upload, leaving the global Portal unframeable. [SWA client principals](https://learn.microsoft.com/en-us/azure/static-web-apps/user-information) → trust identity only behind the opted-in SWA gateway, not merely because a request contains a header. Recheck these contracts when runner policy, SWA auth topology, or CSP generation changes.

Asset cache contract (verified 2026-12-15): following [Vite's separation of development URLs and production hashes](https://vite.dev/guide/assets.html), keep source paths unversioned. Use [Node's `createHash`](https://nodejs.org/api/crypto.html#cryptocreatehashalgorithm-options) on deployed file bytes, without adding a bundler, renaming files, or maintaining a manual bump list. The generated open-source workflow uses `--html-only` to stamp URLs without changing its baseline CSP; the managed workflow always runs the default preflight. Repository checks and deployment boundary tests verify coverage and repeatability. Recheck this contract if the upload path or entry-point asset loading changes.

The private deployment template installs the locked esbuild `0.28.2` and minifies only `web/app.js` before the preflight hashes it. The file stays a classic script with its legal comments and existing URL path; CSP and headers are unchanged. The exported workflow and bootstrap still upload readable JavaScript by default. To opt in manually, run `npm ci --include=dev` and `node scripts/minify-web.mjs --web-dir web` in a **disposable deployment checkout**, before URL stamping or bootstrap staging. Never run it against a working source checkout.

Benchmark (2026-12-23): `npm run test:minify-web` measured 874,363 → 471,872 decoded bytes (46.0% smaller) and 198,363 → 143,402 gzip bytes (27.7% smaller). The test requires at least 25% decoded savings and no gzip growth.

### 1. Prerequisites, RBAC & Cost Boundaries

- **Azure Subscription**:
  - **Minimum RBAC**: `Contributor` on the Subscription (when creating a new Resource Group via `infra/main.bicep` or `azd provision`), **or** `Contributor` on a single pre-existing Resource Group (when deploying `infra/resources.bicep` directly). Subscription `Owner` is **not** required.
- **Extra Accounts Required**:
  - A **GitHub account** for Hub Owner login (`/.auth/login/github`).
  - A **GitHub Copilot** entitlement + `copilot login` (or `COPILOT_GITHUB_TOKEN`) on machines running `adapters/copilot-worker`.
- **Free Tier Limits & Cost Reality**:
  - **Azure Static Web Apps (`Free`)**: $0/month, 100 GB bandwidth/month.
  - **Azure Web PubSub (`Free_F1`)**: $0/month, hard cap of **20 concurrent connections** and **20,000 messages/day**.
  - **Azure Storage (`Standard_LRS`, `StorageV2`)**: Pay-as-you-go (not $0 free tier; typical personal Table + Blob usage costs a few cents per month and scales with stored files).
- **Managed Identity Evaluation**:
  - Azure Static Web Apps (`Free` SKU) Managed Functions do **not** support System-Assigned or User-Assigned Managed Identity (an Azure platform limitation requiring SWA `Standard` SKU + BYO Azure Functions).
  - Both `infra/resources.bicep` and `scripts/provision-azure.ps1` therefore wire Storage and Web PubSub connection strings directly into SWA `appsettings` server-side without printing secrets to stdout or storing them in git.

### 2. Provision Azure Resources

#### Option 1: Declarative Bicep + `azd` (`azure.yaml` + `infra/main.bicep`)

```powershell
azd env new my-agent-hub
azd env set AZURE_LOCATION eastasia
azd env set HUB_OWNER_GITHUB_LOGIN <your-github-username>
azd provision --no-prompt
```

> **Parallel Smoke Testing on an Existing Subscription**: Because Azure limits each subscription to one `Free_F1` Web PubSub instance, you can deploy a temporary parallel environment without touching production by setting `AZURE_WEB_PUBSUB_SKU`:
>
> ```powershell
> azd env new wah-smoke
> azd env set AZURE_LOCATION eastasia
> azd env set AZURE_WEB_PUBSUB_SKU Standard_S1
> azd env set HUB_OWNER_GITHUB_LOGIN <your-github-username>
> azd provision --no-prompt
> # Follow the guarded first-upload instructions in step 3.
> # After verifying /api/health and worker pairing, clean up immediately:
> azd down --purge --force
> ```
>
> (For `az deployment sub create` / `az deployment group create`, pass `webPubSubSku=Standard_S1` in `--parameters`.) `Standard_S1` incurs hourly charges while provisioned, so run `azd down --purge --force` promptly after smoke testing.

#### Option 2: Azure CLI + Bicep (`az deployment`)

```powershell
$sessionSecret = node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
az deployment sub create `
  --location eastasia `
  --template-file infra/main.bicep `
  --parameters environmentName=my-agent-hub location=eastasia ownerGithubLogin=<your-github-username> hubSessionSecret=$sessionSecret
```

To deploy into a pre-existing Resource Group with narrower RBAC:

```powershell
az deployment group create `
  --resource-group <existing-rg> `
  --template-file infra/resources.bicep `
  --parameters environmentName=my-agent-hub ownerGithubLogin=<your-github-username> hubSessionSecret=$sessionSecret
```

#### Option 3: PowerShell Script (`scripts/provision-azure.ps1`)

Creates a new Resource Group, dedicated Storage Account (with 4 Tables + `web-agent-hub` Blob container + CORS), Web PubSub (`Free_F1`), and SWA (`Free`):

```powershell
az login
.\scripts\provision-azure.ps1 -OwnerGithubLogin <your-github-username> -ConfigureSettings -GenerateInitialHostToken
```

> To reuse an existing Storage Account instead of creating a dedicated one, pass `-StorageAccountName <existing-account>`.

### 3. Deploy Web + API & Verify Health

`azd` only provisions infrastructure: its deploy hook rejects uploads. For a newly provisioned, unused SWA, run the guarded bootstrap from a fresh checkout with PowerShell 7, Azure CLI, and Node. Use the Azure default hostname and the **same resource** that was provisioned. For an instance without extra connections or embed parents, the same origin is an explicit allowlist entry and grants no new cross-origin access.

```powershell
$env:HUB_DEPLOY_URL = 'https://<your-swa>.azurestaticapps.net'
$env:HUB_DEPLOY_CONNECT_ORIGINS_JSON = ConvertTo-Json -InputObject @($env:HUB_DEPLOY_URL) -Compress
$env:HUB_DEPLOY_FRAME_ANCESTORS_JSON = ConvertTo-Json -InputObject @($env:HUB_DEPLOY_URL) -Compress
.\scripts\bootstrap-swa.ps1 -SubscriptionId <subscription-id> -ResourceGroup <rg> -Name <swaName>
curl -fsS "$env:HUB_DEPLOY_URL/api/health"
```

The bootstrap checks Azure's [site](https://learn.microsoft.com/en-us/rest/api/appservice/static-sites/get-static-site?view=rest-appservice-2025-03-01) and [build list](https://learn.microsoft.com/en-us/rest/api/appservice/static-sites/get-static-site-builds?view=rest-appservice-2025-03-01) before staging files and again before reading the upload token. Unknown, non-empty, or paginated build lists stop the upload. Run only one bootstrap at a time for the new resource. It applies the shared CSP preflight and builds the initial DSH bundle and both tarball URLs in a fresh temporary staging directory; reruns do not retain previous CSP entries. For existing sites, including sites with missing DSH assets, use the protected workflow; do not bypass it with a direct SWA upload.

Session queues are stored in the existing sessions table; this cloud-only update
requires no adapter installation or additional Azure resources. Each session
supports up to 20 queued items, with an additional serialized document-size cap.
`GET/POST /api/sessions/{id}/queue`, `PATCH/DELETE .../queue/{itemId}`, and
`POST .../queue/{itemId}/steer` use the existing member/session ACL. Append requests
must carry a stable `clientItemId` for retries (the last 100 keys are retained).
`PATCH .../queue` synchronizes `queueCollapsed`; `DELETE .../queue` clears atomically.
Editing uses `editLock: acquire|refresh|release` and a per-window `lockToken`;
leases expire after 45 seconds. Save combines `prompt` with lock release.

Super Master lease contention (2026-12-15): an interactive send waits up to 3s
for the session lease before returning `409 SUPER_MASTER_TRANSITION_BUSY`.
Host message persistence reports the same code as `503` with `Retry-After: 2`.
Both adapters retry terminal assistant replies up to five total attempts, using
the greater of exponential backoff and the `503`/`429` retry hint (capped at 10s).
A retired turn's `409 SUPER_MASTER_STALE_TURN` is not retried. Shutdown flushes
and `in_flight` notices keep short budgets and do not retry ahead of the hint.

WebPubSub publishes revisioned `session.queue.updated` snapshots; page load,
polling and reconnect reconcile the same persisted state. Resume and skip record
the winning action with the queue mutation and mark the failed message resolved.
Concurrent or repeated requests for that turn report the original outcome.
Terminal host message
reports advance the queue without a browser. Existing host heartbeats recover
expired editing/preparation leases and retry committed dispatch outboxes.
Complete prepared envelopes are immutable, independent `queueOutbox:{sessionId}`
records in the existing messages table, using the existing 28,000-character
chunks / Blob fallback. Session CAS atomically removes the queued item and adds
only bounded references plus active-turn IDs; no history is copied into the session.
An interrupted preparation reuses its saved outbox ID and payload. Heartbeats
collect unreferenced preparations only after a ten-minute grace window, including
cleanup triggered by another concurrent delivery. New input must acquire its
session pointer within that window or the submit is rejected for retry.
Known delivered/terminal records are reclaimed once their last session reference
is removed. Host ACK is persisted
before pending-turn deletion, so recovery does not repeat an accepted handoff.
Heartbeat Blob sweeps also discover failed-upload orphans without Table rows,
including deleted sessions; young uploads, live reservations/references and
payloads referenced by a durable Table row are protected. Verifier audit archives
remain read-only through queue APIs and shared submission/recovery.
Normal sends use the same recoverable preparation: request input is persisted
before reserving a bounded session pointer, then prepared envelopes and active
turns are committed together. Recovery rechecks current author/session/target
permissions even for an already committed outbox before attempting transport,
using the envelope's participant and workspace path against the current host
workspace whitelist, participant binding and workspace ACL. Removed/rebound
targets, revoked authors and verifier archives terminate the denied outbox and
clear its active-turn/reference state instead of retrying it indefinitely.
Authorization denial is persisted before deleting any host pending delivery;
failed cancellation keeps the Outbox reference for retry. Host polling shares
the current authorization check and suppresses denied or already-terminal
queue-managed deliveries, including a poll snapshot racing terminal cleanup.
Pending handoffs whose payload references were already reclaimed use bounded
cancellation-only references, so heartbeat or polling revocation cannot strand
successors or resurrect a denied command after ACL restoration. Imported DSH
sessions retain the existing `__ungrouped__` continuation path without treating
that sentinel as a physical workspace; host/session ACL checks still apply.
Handoff authorization and completion use the latest session ETag: a concurrent
`deniedAt` transition is irreversible, including across a pending-write response
or a stale completion CAS. Authorization is checked before pending persistence
and again before realtime publication. A racing successful host ACK suppresses
redundant publication without clearing the accepted active turn.
Prepared envelopes also capture the server-side workspace binding; recovery
compares it with the current binding, including nonempty-to-empty transitions.
Project-derived routing still resolves through the normal participant resolver.
Stop marks outstanding handoffs terminal instead of dropping their cancellation
references. Polling excludes `cancelRequestedAt` turns even if an in-flight write
lands after pending cleanup. Active cancelled turns still wait for a terminal
receipt or an idle-host confirmation before FIFO continuation.
Stop also removes the current preparation reservation and its queued item in the
same session CAS. A stale preparer cannot commit without that reservation and
returns an explicit conflict instead of dispatching after Stop.
Room hop-chain persistence uses that same owner fence, so cancellation cannot
leave a phantom active chain blocking the next item.
Imported Copilot Desktop watch sessions reject queue mutations with HTTP 403;
preparation, recovery and pending polling enforce the same readonly restriction.
Imported DSH sessions retain their authorized continuation behavior.
Server-generated room follow-ups and summaries capture the same routing binding
as user-queued turns. Live isolated-verifier pending commands are allowed only
for their server-registered readonly run while the bound work order is preparing
or verifying; user submissions and archived/stale verifier runs remain denied.
Preparation recovery reuses the authorized checkout bound to the verifier
session. If polling already denied its turn, recovery retains that denial and
checks current authorization before dispatching a fresh run and turn.
Steer retains the queued item's original author and approval policy; the member
requesting Steer is authorized separately, including again at target handoff.
Active-turn metadata retains the Steer actor until settlement so pending polling
still checks both identities after the Outbox payload/reference is reclaimed.
Merged Steer completions settle matching room hop/batch turns as well as queue
turns, using the authenticated host and recorded parent linkage before draining.
Idle recovery replays terminal parent receipts with acknowledged, parent-linked
Steers through that same hop/batch settlement path before FIFO continuation.
Queue settlement rechecks each additional turn's host and parent linkage inside
the session CAS; duplicate parent callbacks cannot clear unrelated active turns
or their Outbox references. Busy hosts and pending Steer deliveries remain active.
Super Master ingress resolves handover/rollover before reserving the Outbox and
keeps its existing transition lease through the durable handoff and failover.
Queued dispatches retain the existing host pending-turn fallback for seven days.
Queue errors remain visible; transient failures retain the item/outbox for retry
or removal, while authorization failures are terminal.
Adapter transport is at-least-once with existing stable-turn-ID deduplication,
not exactly-once execution across a host process crash.

### 4. Pair Local Hosts (No Manual JSON Required)

1. **One-time short-lived pairing code (recommended)**:
   - Owner issues a 10-minute single-use code via `POST /api/agents/pairing-codes` (or Admin UI), then runs on the host:
     ```powershell
     node scripts/pair-copilot-worker.mjs --hub https://<your-hub> --code <pairingCode> --write-env --smoke-test
     ```
2. **Static `HUB_HOST_TOKENS_JSON` (backward-compatible)**:
   - Still fully supported alongside dynamic Agent Nodes and pairing codes:
     ```json
     {
       "my-copilot": "<random-32-byte-secret>"
     }
     ```

### 5. Cleanup

```powershell
# azd deployments:
azd down --purge --force

# Direct az CLI / PowerShell deployments:
az group delete --name <resource-group> --yes --no-wait
```

---

## Part B: Optional Customizations

### 1. Multi-Member / Family Configuration (`HUB_MEMBERS_JSON`)

By default, new Bicep/`azd`/`provision-azure.ps1` deployments set `HUB_MEMBER_PRESET=owner` (single owner). To enable additional members with Passkey QR invites, set `HUB_MEMBERS_JSON` in SWA App Settings (see `.env.example`):

```json
[
  {
    "memberId": "owner",
    "displayName": "Owner",
    "role": "owner",
    "allowedHosts": ["*"],
    "workspaceKey": "owner"
  },
  {
    "memberId": "member1",
    "displayName": "Family Member",
    "role": "family",
    "allowedHosts": ["home-pc"],
    "workspaceKey": "member1"
  }
]
```

Passcode login is automatically disabled when no member defines a `passcode` field.

### 2. Custom Domain & GitHub Actions Auto-Deploy

1. Add DNS `CNAME`: `<hub.example.com>` -> `<your-swa>.azurestaticapps.net`.
2. Bind the hostname:
   ```powershell
   az staticwebapp hostname set -g <rg> -n <swaName> --hostname <hub.example.com>
   ```
3. Store the SWA deployment token in your repository's GitHub Actions secret `AZURE_STATIC_WEB_APPS_API_TOKEN`:
   ```powershell
   az staticwebapp secrets list -g <rg> -n <swaName> --query "properties.apiKey" -o tsv | gh secret set AZURE_STATIC_WEB_APPS_API_TOKEN -R <owner>/<repo>
   ```

### 3. Optional HTTPS Reverse Proxy for Large Blob Downloads (`HUB_BLOB_PUBLIC_BASE_URL`)

- **Normal files (`<= 15 MB`)** stream directly through same-origin `/api/attachments/{memberId}/{attachmentId}`.
- **Large files (`> 15 MB`)** redirect (`?redirect=1`) to Azure Blob SAS URLs. If your users open links inside browsers that flag `*.blob.core.windows.net` (such as WeChat's built-in browser), you can optionally front your Storage Account with a Cloudflare Worker on a custom HTTPS domain (e.g. `https://files.example.com`) and set `HUB_BLOB_PUBLIC_BASE_URL=https://files.example.com` in SWA App Settings:

  ```js
  const ORIGIN = '<your-storage-account>.blob.core.windows.net';

  export default {
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith('/web-agent-hub/')) {
        return new Response('Not Found', { status: 404 });
      }
      url.hostname = ORIGIN;
      url.protocol = 'https:';
      return fetch(new Request(url, request));
    },
  };
  ```
  If you enable a custom Blob proxy domain, also add its origin to `connect-src` in `web/staticwebapp.config.json`.

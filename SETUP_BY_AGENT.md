# Setup by Agent (`SETUP_BY_AGENT.md`)

> Deterministic, non-interactive runbook for an AI Agent (or developer) to deploy **Web Agent Hub** into a **blank Azure Subscription** and connect a local `copilot-worker` end-to-end.

## 0. Prerequisites & Boundaries

Before starting, verify these external prerequisites exist (Web Agent Hub cannot create them automatically):

1. **Azure Subscription** with an authenticated `az` CLI session (`az login`).
   - **Minimum RBAC**: `Contributor` on the target subscription (to create a new Resource Group), **or** `Contributor` on a single pre-existing Resource Group (when using `infra/resources.bicep`). Subscription `Owner` is **not** required.
2. **Node.js `>= 22`** locally.
3. **GitHub account** (required for Owner login via Azure SWA built-in GitHub auth `/.auth/login/github`).
4. **GitHub Copilot CLI / SDK authentication** on the host machine running `copilot-worker` (`copilot login`, or `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` with an active Copilot plan).

### Cost & Free Tier Boundaries (Read Honestly)

- **Azure Static Web Apps (`Free`)**: $0/month (100 GB bandwidth/month, managed Functions included). Note: SWA Free does not support Managed Identity for Managed Functions.
- **Azure Web PubSub (`Free_F1`)**: $0/month, hard-capped at **20 concurrent connections** and **20,000 messages/day** (connections/messages are throttled rather than billed if exceeded).
- **Azure Storage Account (`Standard_LRS`, `StorageV2`)**: **Pay-as-you-go** (not a $0 free tier; typical light personal usage of Table + Blob storage is a few cents per month, and scales with stored attachments/history).
- **GitHub Copilot**: Requires your own active GitHub Copilot plan / model entitlement.

---

## 1. Pre-Flight Check (Non-Interactive)

Run these commands first and abort if any check fails:

```powershell
# 1. Verify Node >= 22
node -v

# 2. Verify active Azure CLI session & subscription
az account show --query "{name:name, id:id, state:state}" -o json

# 3. (Optional) Verify GitHub CLI login to detect owner login
gh api user --jq ".login"
```

---

## 2. Provision the Cloud Hub (Choose One Path)

### Path A: Azure Developer CLI (`azd provision`)

```powershell
# Initialize environment & set owner GitHub login
azd env new my-agent-hub
azd env set AZURE_LOCATION eastasia
azd env set HUB_OWNER_GITHUB_LOGIN <your-github-username>

# Provision RG + Storage + Web PubSub + SWA + App Settings (auto-generates CSPRNG secrets)
azd provision --no-prompt
```

> **Same-Subscription Parallel Smoke Test (`Standard_S1`)**: Azure allows only **1 `Free_F1` Web PubSub instance per subscription**. If your subscription already has a production `Free_F1` Web PubSub, override the SKU to `Standard_S1` for an isolated smoke-test environment and tear it down immediately afterward with `azd down --purge --force`:
>
> ```powershell
> azd env new wah-smoke
> azd env set AZURE_LOCATION eastasia
> azd env set AZURE_WEB_PUBSUB_SKU Standard_S1
> azd env set HUB_OWNER_GITHUB_LOGIN <your-github-username>
> azd provision --no-prompt
> # Follow the guarded first-upload instructions below before checking health.
> # ... run /api/health & pairing smoke checks ...
> azd down --purge --force
> ```
>
> `Standard_S1` is billed per unit-hour (unlike `Free_F1`), so always verify `azd down --purge --force` removes the smoke-test Resource Group when finished.

### Path B: Pure Azure CLI + Bicep (`az deployment sub create`) — Zero `azd` Dependency

```powershell
$location = "eastasia"
$envName = "my-agent-hub"
$ownerLogin = "<your-github-username>"

# Generate true CSPRNG secrets (never hardcode or commit)
$sessionSecret = node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
$initialHostToken = node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"

# 1. Provision Azure infrastructure into a new Resource Group
$deploy = az deployment sub create `
  --location $location `
  --template-file infra/main.bicep `
  --parameters environmentName=$envName location=$location ownerGithubLogin=$ownerLogin hubSessionSecret=$sessionSecret initialHostToken=$initialHostToken initialHostId=my-copilot `
  --query "properties.outputs" -o json | ConvertFrom-Json

$hubUrl = $deploy.HUB_URL.value
$rgName = $deploy.RESOURCE_GROUP_NAME.value
$swaName = $deploy.STATIC_WEB_APP_NAME.value

```

> **Pre-existing Resource Group (narrower RBAC)**: If you only have `Contributor` on an existing Resource Group `<existing-rg>`, run `az deployment group create -g <existing-rg> --template-file infra/resources.bicep ...` instead of `az deployment sub create`.

### Path C: PowerShell Provisioning Script (`scripts/provision-azure.ps1`)

```powershell
.\scripts\provision-azure.ps1 -OwnerGithubLogin <your-github-username> -ConfigureSettings -GenerateInitialHostToken
```

### Guarded first upload

Use `scripts/bootstrap-swa.ps1` with the explicitly selected subscription, resource group, and app name, following the [deployment guide](docs/deployment.md#3-deploy-web--api--verify-health). It accepts only an unused site; send all subsequent uploads through the protected workflow. Do not invoke `azd up`, `azd deploy`, or the SWA CLI directly to upload the app.

---

## 3. Health Check Verification

Verify the deployed Hub API is reachable and wired to Storage + Web PubSub:

```powershell
curl -sS "$hubUrl/api/health"
```

Expected JSON response:

```json
{
  "ok": true,
  "service": "web-agent-hub-api",
  "storageConfigured": true,
  "pubsubConfigured": true,
  "sessionSecretConfigured": true,
  "auth": {
    "githubOwnerEnabled": true,
    "passkeyEnabled": true,
    "passcodeEnabled": false
  }
}
```

---

## 4. Pair & Connect Local `copilot-worker` (No Manual JSON Required)

### Option 1: Using a 10-Minute One-Time Pairing Code (Recommended for Additional Machines)

1. Owner signs in to `$hubUrl` via GitHub (`/.auth/login/github`), opens Admin (or calls `POST /api/agents/pairing-codes` with owner cookie/session) to obtain a single-use `pair_...` code.
2. On the target host machine, run:

```powershell
node scripts/pair-copilot-worker.mjs `
  --hub "$hubUrl" `
  --code "<pairingCode>" `
  --host-id my-copilot `
  --name "My Copilot Worker" `
  --write-env `
  --smoke-test
```

### Option 2: Using the Initial Host Token from Deployment

```powershell
node scripts/pair-copilot-worker.mjs `
  --hub "$hubUrl" `
  --host-id my-copilot `
  --token "$initialHostToken" `
  --name "My Copilot Worker" `
  --write-env `
  --smoke-test
```

> Add `--write-windows-env` on Windows to persist `COPILOT_HUB_*` into User environment variables without printing the token.

### Start the Worker

```powershell
# Install optional Copilot SDK (recommended)
npm --prefix adapters/copilot-worker install

# Foreground test run (loads env vars from your shell or Windows User env)
node adapters/copilot-worker/src/index.mjs

# Or run under auto-updating supervisor (recommended for always-on hosts)
node adapters/copilot-worker/src/supervisor.mjs
```

---

## 5. End-to-End Smoke Verification (Discover / Ask / Dispatch / Stop)

Once `copilot-worker` is running and connected to Web PubSub:

1. **Discover**: Open `$hubUrl`, sign in with GitHub (`HUB_OWNER_GITHUB_LOGIN`), and confirm `my-copilot` appears **Online** in the sidebar with its local workspace tree and models.
2. **Ask (Read-only)**: Start a session on `my-copilot` and ask `"List the top-level files in this workspace and report the current git branch."` Verify streaming deltas appear and persist across page refresh.
3. **Dispatch (Task execution)**: Ask the agent to perform a bounded task (e.g., `"Create a temporary check summary or run a single unit test"`) and verify completion + status indicator returns to idle.
4. **Stop (Abort active turn)**: Start a long-running prompt (e.g., `"Count slowly from 1 to 200 with a short explanation for each number"`), click **Stop** while streaming, and confirm the turn aborts cleanly and the worker remains online and ready for the next prompt.

---

## 6. Full Cleanup

Delete all provisioned Azure resources cleanly:

```powershell
# If deployed via azd:
azd down --purge --force

# If deployed via az CLI / provision-azure.ps1:
az group delete --name "<resourceGroupName>" --yes --no-wait
```

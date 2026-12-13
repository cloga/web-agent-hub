<#
.SYNOPSIS
  Idempotently provisions Azure resources for Web Agent Hub on the Free tier:
  - Resource Group (created if missing)
  - Dedicated Azure Storage Account (Table + Blob persistence, or reuses an existing one if -StorageAccountName is supplied)
  - Azure Web PubSub (Free_F1: 20 concurrent connections, 20,000 messages/day, hard cap)
  - Azure Static Web App (Free)

.NOTES
  Minimum RBAC required:
  - Contributor on the target Subscription (to create a new Resource Group), OR
  - Contributor on an existing Resource Group (when targeting a pre-created RG).
  Subscription Owner is NOT required.

.EXAMPLE
  az login
  .\scripts\provision-azure.ps1 -OwnerGithubLogin <your-github-login> -ConfigureSettings -GenerateInitialHostToken
#>
[CmdletBinding()]
param(
  [string]$SubscriptionId = '',
  [string]$ResourceGroup = 'web-agent-hub-rg',
  [string]$Location = 'eastasia',
  [string]$StorageAccountName = '',
  [string]$WebPubSubName = '',
  [string]$SwaName = '',
  [string]$CustomDomain = '',
  [string]$BlobPublicBaseUrl = '',
  [string]$OwnerGithubLogin = '',
  [string]$MemberPreset = 'owner',
  [string]$InitialHostId = 'my-copilot',
  [switch]$GenerateInitialHostToken,
  [switch]$ConfigureSettings
)

$ErrorActionPreference = 'Stop'

function New-CryptoSecret([int]$NumBytes = 32) {
  $bytes = New-Object byte[] $NumBytes
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  return ([Convert]::ToBase64String($bytes)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

Write-Host "[1/6] Verifying target Azure subscription..."
if ($SubscriptionId) {
  $sub = az account show --subscription $SubscriptionId --query "{name:name, id:id, state:state}" -o json | ConvertFrom-Json
} else {
  $sub = az account show --query "{name:name, id:id, state:state}" -o json | ConvertFrom-Json
}
if (-not $sub -or -not $sub.id) {
  throw "No active Azure subscription found. Run 'az login' first or pass -SubscriptionId."
}
$SubscriptionId = $sub.id
Write-Host "      Verified subscription: $($sub.name) ($SubscriptionId)"

# Derive deterministic, collision-resistant default names from SubscriptionId + ResourceGroup
$sha = [System.Security.Cryptography.SHA256]::Create()
$hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$SubscriptionId|$ResourceGroup"))
$suffix = (-join ($hashBytes[0..3] | ForEach-Object { $_.ToString('x2') }))

if (-not $StorageAccountName) { $StorageAccountName = "wahst$suffix" }
if (-not $WebPubSubName) { $WebPubSubName = "wah-wps-$suffix" }
if (-not $SwaName) { $SwaName = "wah-swa-$suffix" }

if (-not $OwnerGithubLogin) {
  $ghCmd = Get-Command gh -ErrorAction SilentlyContinue
  if ($ghCmd) {
    $detected = (& $ghCmd.Source api user --jq '.login' 2>$null)
    if ($detected) {
      $OwnerGithubLogin = $detected.Trim()
      Write-Host "      Detected GitHub owner login via gh CLI: $OwnerGithubLogin"
    }
  }
}

Write-Host "[2/6] Ensuring Resource Group ($ResourceGroup in $Location) exists..."
az group create `
  --subscription $SubscriptionId `
  --name $ResourceGroup `
  --location $Location `
  -o none
Write-Host "      Resource Group ready: $ResourceGroup"

Write-Host "[3/6] Ensuring Storage Account ($StorageAccountName) exists..."
$existingStorage = az storage account show --subscription $SubscriptionId -g $ResourceGroup -n $StorageAccountName --query "name" -o tsv 2>$null
if (-not $existingStorage) {
  az storage account create `
    --subscription $SubscriptionId `
    --resource-group $ResourceGroup `
    --name $StorageAccountName `
    --location $Location `
    --sku Standard_LRS `
    --kind StorageV2 `
    --min-tls-version TLS1_2 `
    --allow-blob-public-access false `
    --https-only true `
    -o none
  Write-Host "      Created dedicated Storage Account: $StorageAccountName"
} else {
  Write-Host "      Reusing existing Storage Account: $StorageAccountName"
}

Write-Host "[4/6] Ensuring Azure Web PubSub ($WebPubSubName, Free_F1) and Static Web App ($SwaName, Free) exist..."
$existingWps = az webpubsub show --subscription $SubscriptionId -g $ResourceGroup -n $WebPubSubName --query "name" -o tsv 2>$null
if (-not $existingWps) {
  az webpubsub create `
    --subscription $SubscriptionId `
    --resource-group $ResourceGroup `
    --name $WebPubSubName `
    --location $Location `
    --sku Free_F1 `
    --unit-count 1 `
    -o none
  Write-Host "      Created Web PubSub: $WebPubSubName (Free_F1)"
} else {
  Write-Host "      Web PubSub already exists: $WebPubSubName"
}

$existingSwa = az staticwebapp show --subscription $SubscriptionId -g $ResourceGroup -n $SwaName --query "defaultHostname" -o tsv 2>$null
if (-not $existingSwa) {
  az staticwebapp create `
    --subscription $SubscriptionId `
    --resource-group $ResourceGroup `
    --name $SwaName `
    --location $Location `
    --sku Free `
    -o none
  $existingSwa = az staticwebapp show --subscription $SubscriptionId -g $ResourceGroup -n $SwaName --query "defaultHostname" -o tsv
  Write-Host "      Created SWA: $SwaName -> https://$existingSwa"
} else {
  Write-Host "      SWA already exists: $SwaName -> https://$existingSwa"
}

$hubUrl = if ($CustomDomain) { "https://$CustomDomain" } else { "https://$existingSwa" }

Write-Host "[5/6] Ensuring blob container 'web-agent-hub', tables, and CORS rules exist in $StorageAccountName..."
$storageConn = az storage account show-connection-string --subscription $SubscriptionId -g $ResourceGroup -n $StorageAccountName --query "connectionString" -o tsv

az storage container create `
  --connection-string $storageConn `
  --name web-agent-hub `
  -o none 2>$null

foreach ($tbl in @('WebAgentHubHosts', 'WebAgentHubSessions', 'WebAgentHubMessages', 'WebAgentHubAuth')) {
  az storage table create --connection-string $storageConn --name $tbl -o none 2>$null
}

$corsOrigins = @("https://$existingSwa")
if ($CustomDomain) { $corsOrigins += "https://$CustomDomain" }
$existingCors = az storage cors list --services b --connection-string $storageConn -o json | ConvertFrom-Json
$primaryOrigin = $corsOrigins[0]
$hasHubCors = $existingCors | Where-Object { $_.AllowedOrigins -like "*$primaryOrigin*" -and $_.AllowedMethods -like "*PUT*" }
if (-not $hasHubCors) {
  az storage cors add `
    --connection-string $storageConn `
    --services b `
    --methods GET HEAD OPTIONS PUT `
    --origins $corsOrigins `
    --allowed-headers "content-type" "content-length" "x-ms-blob-type" "x-ms-meta-*" `
    --exposed-headers "etag" "x-ms-request-id" `
    --max-age 3600 `
    -o none
  Write-Host "      Added Blob CORS rule for $($corsOrigins -join ', ')"
} else {
  Write-Host "      Blob CORS rule already exists for $primaryOrigin"
}

$generatedHostToken = ''
if ($ConfigureSettings) {
  Write-Host "[6/6] Wiring Web PubSub + Storage connection strings into SWA App Settings (secrets never printed)..."
  $wpsConn = az webpubsub key show --subscription $SubscriptionId -g $ResourceGroup -n $WebPubSubName --query "primaryConnectionString" -o tsv
  $sessionSecret = New-CryptoSecret 32

  $settingPairs = @(
    "WEB_PUBSUB_CONNECTION_STRING=$wpsConn",
    "HUB_STORAGE_CONNECTION_STRING=$storageConn",
    "HUB_SESSION_SECRET=$sessionSecret",
    "WEB_PUBSUB_HUB=agenthub",
    "HUB_PUBLIC_URL=$hubUrl"
    "HUB_TRUST_SWA_PRINCIPAL=1"
  )
  if ($OwnerGithubLogin) {
    $settingPairs += "HUB_OWNER_GITHUB_LOGIN=$OwnerGithubLogin"
  }
  if ($MemberPreset) {
    $settingPairs += "HUB_MEMBER_PRESET=$MemberPreset"
  }
  if ($BlobPublicBaseUrl) {
    $settingPairs += "HUB_BLOB_PUBLIC_BASE_URL=$BlobPublicBaseUrl"
  }
  if ($GenerateInitialHostToken) {
    $generatedHostToken = New-CryptoSecret 32
    $hostTokensObj = @{}
    $hostTokensObj[$InitialHostId] = $generatedHostToken
    $hostTokensJson = ($hostTokensObj | ConvertTo-Json -Compress)
    $settingPairs += "HUB_HOST_TOKENS_JSON=$hostTokensJson"
  }

  az staticwebapp appsettings set `
    --subscription $SubscriptionId `
    --resource-group $ResourceGroup `
    --name $SwaName `
    --setting-names $settingPairs `
    -o none
  Write-Host "      Updated SWA App Settings cleanly."
} else {
  Write-Host "[6/6] Skipped App Settings mutation (pass -ConfigureSettings to wire connection strings)."
}

Write-Host ""
Write-Host "=== Deployment Summary ==="
Write-Host "Resource Group  : $ResourceGroup ($Location)"
Write-Host "Storage Account : $StorageAccountName"
Write-Host "Web PubSub      : $WebPubSubName (Free_F1)"
Write-Host "Static Web App  : $SwaName"
Write-Host "Hub URL         : $hubUrl"
Write-Host ""
Write-Host "=== Next Steps ==="
Write-Host "1. Follow docs/deployment.md to configure the CSP allowlists and deploy web + API:"
Write-Host "   For an unused site only: .\scripts\bootstrap-swa.ps1 -SubscriptionId $SubscriptionId -ResourceGroup '$ResourceGroup' -Name $SwaName"
Write-Host "   For an existing site: use the protected deployment workflow; do not upload directly."
Write-Host "2. Verify health:"
Write-Host "   curl -sS $hubUrl/api/health"
if ($generatedHostToken) {
  Write-Host "3. Pair local copilot-worker (using generated initial host token for '$InitialHostId'):"
  Write-Host "   node scripts/pair-copilot-worker.mjs --hub $hubUrl --host-id $InitialHostId --token <INITIAL_HOST_TOKEN_FROM_ENV> --write-env --smoke-test"
  Write-Host "   (Initial token was written to SWA app setting HUB_HOST_TOKENS_JSON; retrieve or rotate anytime via Admin UI or pairing codes.)"
} else {
  Write-Host "3. Pair local copilot-worker:"
  Write-Host "   Sign in at $hubUrl -> Admin -> Agents -> Create Pairing Code (or POST /api/agents/pairing-codes), then run:"
  Write-Host "   node scripts/pair-copilot-worker.mjs --hub $hubUrl --code <pairingCode> --write-env --smoke-test"
}
if ($CustomDomain) {
  Write-Host "4. Optional Custom Domain DNS CNAME:"
  Write-Host "   $CustomDomain  CNAME  $existingSwa"
  Write-Host "   az staticwebapp hostname set --subscription $SubscriptionId -g $ResourceGroup -n $SwaName --hostname $CustomDomain"
}
Write-Host ""
Write-Host "=== Cleanup ==="
Write-Host "   az group delete --subscription $SubscriptionId --name $ResourceGroup --yes --no-wait"

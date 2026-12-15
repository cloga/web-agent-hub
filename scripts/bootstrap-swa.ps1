#Requires -Version 7.0
param(
    [Parameter(Mandatory)][guid]$SubscriptionId,
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_.()-]{1,90}$')][string]$ResourceGroup,
    [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9-]{1,60}$')][string]$Name
)

$ErrorActionPreference = 'Stop'
$resource = "https://management.azure.com/subscriptions/$SubscriptionId/resourceGroups/$([uri]::EscapeDataString($ResourceGroup))/providers/Microsoft.Web/staticSites/$Name"
$version = 'api-version=2025-03-01'

function Get-AzureJson([string]$Url) {
    $json = az rest --method get --url $Url --output json --only-show-errors
    if ($LASTEXITCODE -ne 0 -or !$json) { throw 'Cannot verify the Azure bootstrap target.' }
    return ($json -join "`n" | ConvertFrom-Json -AsHashtable)
}

function Assert-UnusedSite {
    $site = Get-AzureJson "${resource}?$version"
    $hostName = $site.properties.defaultHostname
    if ($hostName -notmatch '^[a-z0-9.-]+\.azurestaticapps\.net$' -or
        $env:HUB_DEPLOY_URL.TrimEnd('/') -cne "https://$hostName") {
        throw 'HUB_DEPLOY_URL must match the Azure default hostname of the bootstrap target.'
    }
    $builds = Get-AzureJson "$resource/builds?$version"
    if ($builds.value -isnot [array] -or $builds.value.Count -ne 0 -or $builds.nextLink) {
        throw 'Bootstrap requires a verified empty Azure build list. Use the protected workflow for an existing site.'
    }
}

function Invoke-Step([scriptblock]$Command) {
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "Bootstrap command failed (exit $LASTEXITCODE)." }
}

if (!$env:HUB_DEPLOY_URL) { throw 'HUB_DEPLOY_URL is required for bootstrap.' }
Push-Location (Join-Path $PSScriptRoot '..')
$staging = $null
try {
    Assert-UnusedSite
    $staging = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "wah-bootstrap-$([guid]::NewGuid())")
    $web = (New-Item -ItemType Directory -Path (Join-Path $staging.FullName 'web')).FullName
    Get-ChildItem web -Force | Where-Object Name -ne 'releases' | Copy-Item -Destination $web -Recurse
    $config = Join-Path $web 'staticwebapp.config.json'
    $html = Join-Path $web 'index.html'
    Invoke-Step { node scripts/configure-swa-deployment.mjs --out $config --html-out $html }
    Invoke-Step { npm --prefix api ci --omit=dev --no-audit --no-fund }
    $copilotOut = Join-Path $web 'releases/copilot-worker'
    Invoke-Step { node adapters/copilot-worker/scripts/build-release.mjs --out $copilotOut }
    Invoke-Step { node adapters/dsh-plugin/scripts/build.mjs }
    $outDir = Join-Path $web 'releases/dsh-plugin'
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $packageVersion = (Get-Content adapters/dsh-plugin/package.json -Raw | ConvertFrom-Json).version
    Push-Location adapters/dsh-plugin
    try {
        Invoke-Step { npm pack --pack-destination $outDir }
    } finally {
        Pop-Location
    }
    $tarball = Join-Path $outDir "dsh-web-agent-hub-$packageVersion.tgz"
    if (!(Test-Path -LiteralPath $tarball -PathType Leaf)) { throw 'DSH shell tarball was not built.' }
    Invoke-Step { node adapters/dsh-plugin/scripts/build-release.mjs --out $outDir --shell-tarball $tarball }

    Assert-UnusedSite
    $token = az staticwebapp secrets list --subscription $SubscriptionId --resource-group $ResourceGroup --name $Name --query properties.apiKey --output tsv --only-show-errors
    if ($LASTEXITCODE -ne 0 -or $token -isnot [string] -or !$token.Trim()) { throw 'No deployment token for the verified bootstrap target.' }
    $previousToken = $env:SWA_CLI_DEPLOYMENT_TOKEN
    try {
        $env:SWA_CLI_DEPLOYMENT_TOKEN = $token
        Invoke-Step { npx --yes @azure/static-web-apps-cli deploy $web --swa-config-location $web --api-location ./api --api-language node --api-version 20 --env production --no-use-keychain }
    } finally {
        $env:SWA_CLI_DEPLOYMENT_TOKEN = $previousToken
    }
} finally {
    Pop-Location
    if ($staging) { Remove-Item -LiteralPath $staging.FullName -Recurse -Force }
}

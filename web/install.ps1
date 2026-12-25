[CmdletBinding()]
param(
    [string]$Hub = '',
    [string]$Code = '',
    [ValidateSet('copilot-cli', 'dsh')][string]$Adapter = 'copilot-cli',
    [string]$Name = '',
    [string]$HostId = '',
    [switch]$Status,
    [switch]$Uninstall,
    [switch]$Purge,
    [switch]$DryRun,
    [switch]$Help
)

function Install-WebAgentHub {
    [CmdletBinding()]
    param(
        [string]$Hub = '',
        [string]$Code = '',
        [ValidateSet('copilot-cli', 'dsh')][string]$Adapter = 'copilot-cli',
        [string]$Name = '',
        [string]$HostId = '',
        [switch]$Status,
        [switch]$Uninstall,
        [switch]$Purge,
        [switch]$DryRun,
        [switch]$Help
    )

    $ErrorActionPreference = 'Stop'
    $taskName = 'WebAgentHub-CopilotWorker'
    $baseDir = Join-Path $env:USERPROFILE '.web-agent-hub'
    $runtimeDir = Join-Path $baseDir 'runtime'
    $envFile = Join-Path $baseDir 'worker.env'
    $dshEnvFile = Join-Path $baseDir 'dsh-worker.env'
    $runnerScript = Join-Path $baseDir 'run-copilot-worker.ps1'
    $vbsLauncher = Join-Path $baseDir 'launch-copilot-worker.vbs'

    if ($Help) {
        Write-Host @"
Web Agent Hub Installer (Windows PowerShell 5.1 & 7+)
Usage:
  irm <hub>/install.ps1 | iex; Install-WebAgentHub -Hub <url> -Code <pairingCode>
  .\install.ps1 -Hub <url> -Code <pairingCode> [-Adapter copilot-cli|dsh] [-Name <name>] [-HostId <id>]
  .\install.ps1 -Status [-Hub <url>] | -Uninstall [-Purge] | -DryRun
"@
        return
    }

    function Write-HubLog([string]$Message) { Write-Host "[web-agent-hub] $Message" }
    function Write-Utf8NoBom([string]$Path, [string]$Content) {
        [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
    }
    function Read-SavedHubUrl([string]$Path, [string]$Key) {
        if (-not (Test-Path -LiteralPath $Path)) { return '' }
        foreach ($line in (Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)) {
            if ($line -match ("^" + [regex]::Escape($Key) + "=(.*)$")) { return $Matches[1].Trim() }
        }
        return ''
    }
    function Resolve-CleanHub([string]$Raw) {
        $clean = ($Raw -as [string]).Trim().TrimEnd('/')
        if ($clean -match '^https://\S+$' -or $clean -match '^http://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(/.*)?$') { return $clean }
        throw "Invalid -Hub URL '$Raw'. Must use https:// (or http://localhost for local dev)."
    }
    function Resolve-Node22 {
        $cmd = Get-Command node -ErrorAction SilentlyContinue
        if (-not $cmd) { throw 'Node.js >= 22 is required ("node" not found on PATH). Install Node 22 LTS from https://nodejs.org/ and retry.' }
        $ver = (& $cmd.Source -v 2>$null | Out-String).Trim()
        if ($ver -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) { throw "Node.js >= 22 is required (found '$ver'). Upgrade to Node 22 LTS and retry." }
        return @{ Path = $cmd.Source; Version = $ver }
    }
    function Resolve-AbsoluteUrl([string]$BaseHub, [string]$Candidate) {
        if ($Candidate -match '^https?://') { return $Candidate }
        return (New-Object System.Uri((New-Object System.Uri(($BaseHub + '/'))), $Candidate)).AbsoluteUri
    }

    if (-not $Hub) { $Hub = $env:WEB_AGENT_HUB_URL }
    if (-not $Hub) { $Hub = Read-SavedHubUrl -Path $envFile -Key 'COPILOT_HUB_URL' }

    if ($Status) {
        Write-HubLog '=== Web Agent Hub Host Status ==='
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if ($nodeCmd) { Write-HubLog "Node.js: $((& $nodeCmd.Source -v 2>$null | Out-String).Trim()) ($($nodeCmd.Source))" } else { Write-HubLog 'Node.js: NOT INSTALLED (>= 22 required)' }
        Write-HubLog ("Env file: $envFile (" + $(if (Test-Path -LiteralPath $envFile) { 'present, secrets redacted' } else { 'absent' }) + ')')
        $ptrFile = Join-Path $runtimeDir 'current.json'
        if (Test-Path -LiteralPath $ptrFile) {
            try {
                $ptr = Get-Content -LiteralPath $ptrFile -Raw | ConvertFrom-Json
                $shaShort = if ($ptr.sha256) { $ptr.sha256.Substring(0, [Math]::Min(12, $ptr.sha256.Length)) } else { '' }
                Write-HubLog "Runtime: v$($ptr.version) (sha256=$shaShort)"
            } catch { Write-HubLog "Runtime: unreadable pointer at $ptrFile" }
        } else { Write-HubLog 'Runtime: not installed' }
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Write-HubLog ("Scheduled Task ($taskName): " + $(if ($task) { $task.State } else { 'not registered' }))
        if ($Hub) {
            $cleanHub = Resolve-CleanHub $Hub
            try {
                $health = Invoke-RestMethod -Method Get -Uri "$cleanHub/api/health" -Headers @{ Accept = 'application/json' }
                Write-HubLog ("Hub /api/health: " + $(if ($health -and $health.ok -eq $true) { "OK ($cleanHub)" } else { "FAILED ($cleanHub)" }))
            } catch { Write-HubLog "Hub /api/health: UNREACHABLE ($($_.Exception.Message))" }
        } else { Write-HubLog 'Hub /api/health: skipped (pass -Hub <url> or configure worker.env)' }
        return
    }

    function Stop-ExistingWorkerProcesses {
        param([switch]$UnregisterTask)
        if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
            Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            if ($UnregisterTask) {
                Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
                Write-HubLog "Unregistered Scheduled Task '$taskName'."
            }
        }
        try {
            $escaped = [regex]::Escape($runtimeDir)
            Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -and ($_.CommandLine -match $escaped) } |
                ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        } catch {}
    }

    if ($Uninstall) {
        if ($DryRun) {
            Write-HubLog "[dry-run] Would stop/unregister '$taskName', stop processes under '$runtimeDir', and remove runtime/launchers"
            Write-HubLog ($(if ($Purge) { "[dry-run] Would purge '$envFile' and '$dshEnvFile'" } else { "[dry-run] Would keep '$envFile' (pass -Purge to delete)" }))
            return
        }
        Stop-ExistingWorkerProcesses -UnregisterTask
        foreach ($target in @($runtimeDir, $runnerScript, $vbsLauncher)) {
            if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue }
        }
        Write-HubLog 'Removed runtime directory and launcher scripts.'
        if ($Purge) {
            foreach ($ef in @($envFile, $dshEnvFile)) {
                if (Test-Path -LiteralPath $ef) { Remove-Item -LiteralPath $ef -Force -ErrorAction SilentlyContinue }
            }
            Write-HubLog 'Purged saved credential env files.'
        } else { Write-HubLog "Kept '$envFile' (pass -Purge to delete credentials)." }
        return
    }

    if (-not $Hub) { throw 'Missing -Hub <url> (or set WEB_AGENT_HUB_URL).' }
    $cleanHub = Resolve-CleanHub $Hub

    if ($Adapter -eq 'dsh') {
        if (-not $Code) { throw 'Missing -Code <pairingCode> for DSH adapter pairing.' }
        if ($DryRun) {
            Write-HubLog "[dry-run] Adapter: dsh | Hub: $cleanHub"
            Write-HubLog "[dry-run] Would pair at $cleanHub/api/hosts/pair, set User DSH_HUB_* vars, fetch/verify DSH .tgz, and run dsh.cmd plugin --profile desktop add"
            return
        }
        $pairBody = @{ pairingCode = $Code; adapterType = 'dsh'; displayName = if ($Name) { $Name } else { "$($env:COMPUTERNAME)-dsh" } }
        if ($HostId) { $pairBody.agentId = $HostId }
        $paired = Invoke-RestMethod -Method Post -Uri "$cleanHub/api/hosts/pair" -ContentType 'application/json' -Body ($pairBody | ConvertTo-Json -Compress)
        if (-not $paired -or -not $paired.ok -or -not $paired.hostToken -or -not $paired.hostId) { throw 'DSH host pairing failed.' }
        [Environment]::SetEnvironmentVariable('DSH_HUB_URL', $cleanHub, 'User')
        [Environment]::SetEnvironmentVariable('DSH_HUB_HOST_ID', [string]$paired.hostId, 'User')
        [Environment]::SetEnvironmentVariable('DSH_HUB_HOST_TOKEN', [string]$paired.hostToken, 'User')
        [Environment]::SetEnvironmentVariable('DSH_HUB_DISPLAY_NAME', [string](if ($paired.displayName) { $paired.displayName } else { $pairBody.displayName }), 'User')
        Write-HubLog "Paired DSH host '$($paired.hostId)' and saved User-scope DSH_HUB_* env vars."

        if (-not (Test-Path -LiteralPath $baseDir)) { New-Item -ItemType Directory -Path $baseDir -Force | Out-Null }
        $manifest = Invoke-RestMethod -Method Get -Uri "$cleanHub/releases/dsh-plugin/manifest.json" -Headers @{ Accept = 'application/json' }
        $rawTgz = [string]($manifest.shellTarballUrl, $manifest.shellTarballPath, $manifest.shellTarball, $manifest.shellLatestTarballPath | Where-Object { $_ } | Select-Object -First 1)
        if (-not $rawTgz) { throw 'DSH manifest missing shell tarball URL/path.' }
        $tgzPath = Join-Path $baseDir 'dsh-web-agent-hub.tgz'
        Invoke-WebRequest -Uri (Resolve-AbsoluteUrl -BaseHub $cleanHub -Candidate $rawTgz) -OutFile $tgzPath -UseBasicParsing
        if ($manifest.shellTarballSha256) {
            $actual = (Get-FileHash -LiteralPath $tgzPath -Algorithm SHA256).Hash.ToLowerInvariant()
            $expected = ([string]$manifest.shellTarballSha256).Trim().ToLowerInvariant()
            if ($actual -ne $expected) { Remove-Item -LiteralPath $tgzPath -Force -ErrorAction SilentlyContinue; throw "DSH tarball SHA-256 mismatch: expected $expected, got $actual" }
        }
        $dshCmd = Get-Command dsh.cmd -ErrorAction SilentlyContinue
        if (-not $dshCmd) { $dshCmd = Get-Command dsh -ErrorAction SilentlyContinue }
        if ($dshCmd) {
            & $dshCmd.Source plugin --profile desktop add $tgzPath
            Write-HubLog 'Installed DSH plugin shell tarball. Restart DSH Desktop once no active DSH turn is running.'
        } else {
            Write-HubLog "Downloaded DSH tarball to '$tgzPath'. Run: dsh.cmd plugin --profile desktop add `"$tgzPath`" and restart DSH Desktop once idle."
        }
        return
    }

    if (-not $Code -and -not (Test-Path -LiteralPath $envFile)) { throw "Missing -Code <pairingCode> (no existing '$envFile' found)." }
    if ($DryRun) {
        Write-HubLog "[dry-run] Adapter: copilot-cli (Windows) | Hub: $cleanHub"
        Write-HubLog ($(if ($Code) { "[dry-run] Would pair at $cleanHub/api/hosts/pair -> $envFile (ACL locked)" } else { "[dry-run] Would reuse $envFile" }))
        Write-HubLog "[dry-run] Would download/verify manifest + bundle.bin -> $runtimeDir\current, install @github/copilot-sdk, and register Scheduled Task '$taskName'"
        return
    }

    $nodeInfo = Resolve-Node22
    Write-HubLog "Using Node $($nodeInfo.Version) ($($nodeInfo.Path))"
    if (-not (Test-Path -LiteralPath $baseDir)) { New-Item -ItemType Directory -Path $baseDir -Force | Out-Null }

    if ($Code) {
        $pairBody = @{ pairingCode = $Code; adapterType = 'copilot-cli'; displayName = if ($Name) { $Name } else { "$($env:COMPUTERNAME)-copilot" } }
        if ($HostId) { $pairBody.agentId = $HostId }
        $paired = Invoke-RestMethod -Method Post -Uri "$cleanHub/api/hosts/pair" -ContentType 'application/json' -Body ($pairBody | ConvertTo-Json -Compress)
        if (-not $paired -or -not $paired.ok -or -not $paired.hostToken -or -not $paired.hostId) { throw 'Host pairing failed.' }
        $cleanVal = { param($v) (([string]$v) -replace '[\r\n]', '').Trim() }
        $envLines = @(
            '# Generated by Web Agent Hub installer',
            ('COPILOT_HUB_URL=' + (& $cleanVal $cleanHub)),
            ('COPILOT_HUB_HOST_ID=' + (& $cleanVal $paired.hostId)),
            ('COPILOT_HUB_HOST_TOKEN=' + (& $cleanVal $paired.hostToken)),
            ('COPILOT_HUB_DISPLAY_NAME=' + (& $cleanVal (if ($paired.displayName) { $paired.displayName } else { $pairBody.displayName }))),
            ('COPILOT_WORKER_RUNTIME_DIR=' + (& $cleanVal $runtimeDir)),
            ''
        )
        Write-Utf8NoBom -Path $envFile -Content ($envLines -join "`n")
        & icacls $envFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
        Write-HubLog "Paired host '$($paired.hostId)' -> $envFile (ACL locked to $($env:USERNAME))"
    } else { Write-HubLog "Reusing existing credentials in $envFile" }

    Write-HubLog 'Downloading and verifying copilot-worker release bundle...'
    if (-not (Test-Path -LiteralPath $runtimeDir)) { New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null }
    $manifest = Invoke-RestMethod -Method Get -Uri "$cleanHub/releases/copilot-worker/manifest.json" -Headers @{ Accept = 'application/json' }
    $expectedSha = ([string](if ($manifest.bundleSha256) { $manifest.bundleSha256 } else { $manifest.sha256 })).Trim().ToLowerInvariant()
    if ($expectedSha -notmatch '^[a-f0-9]{64}$') { throw 'Release manifest missing valid SHA-256.' }
    $rawBundle = [string](if ($manifest.bundleUrl) { $manifest.bundleUrl } elseif ($manifest.bundlePath) { $manifest.bundlePath } else { '/releases/copilot-worker/bundle.bin' })
    $bundlePath = Join-Path $runtimeDir 'bundle.download.bin'
    Invoke-WebRequest -Uri (Resolve-AbsoluteUrl -BaseHub $cleanHub -Candidate $rawBundle) -OutFile $bundlePath -UseBasicParsing
    $actualSha = (Get-FileHash -LiteralPath $bundlePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha -ne $expectedSha) { Remove-Item -LiteralPath $bundlePath -Force -ErrorAction SilentlyContinue; throw "Bundle SHA-256 mismatch: expected $expectedSha, got $actualSha" }

    # Stop any running supervisor/worker holding handles on runtime\current before swapping directories.
    Stop-ExistingWorkerProcesses
    Start-Sleep -Milliseconds 300

    $env:WAH_BUNDLE_PATH = $bundlePath; $env:WAH_RUNTIME_DIR = $runtimeDir; $env:WAH_EXPECTED_SHA = $actualSha; $env:WAH_MANIFEST_VERSION = [string]$manifest.version
    try {
        & $nodeInfo.Path -e @'
const fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");
const isSafeRel = (r) => Boolean(r && typeof r === "string" && !r.startsWith("/") && !r.startsWith("\\") && !r.includes("\0") && !/^[a-zA-Z]:/.test(r) && r.split(/[\\/]+/).every((p) => p && p !== "." && p !== ".."));
const runtimeDir = path.resolve(process.env.WAH_RUNTIME_DIR);
const payload = JSON.parse(zlib.gunzipSync(fs.readFileSync(process.env.WAH_BUNDLE_PATH)).toString("utf8"));
if (!payload || typeof payload.files !== "object" || !payload.files) throw new Error("Invalid bundle payload");
const staging = path.join(runtimeDir, ".staging-" + process.pid + "-" + Date.now()), current = path.join(runtimeDir, "current"), backup = path.join(runtimeDir, ".backup-" + process.pid + "-" + Date.now());
fs.mkdirSync(staging, { recursive: true });
try {
  for (const [rel, content] of Object.entries(payload.files)) {
    if (!isSafeRel(rel)) throw new Error("Rejected unsafe bundle path: " + rel);
    const dest = path.resolve(staging, rel);
    if (!dest.startsWith(staging + path.sep)) throw new Error("Path traversal blocked: " + rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, String(content), "utf8");
  }
  if (fs.existsSync(current)) fs.renameSync(current, backup);
  fs.renameSync(staging, current);
  if (fs.existsSync(backup)) fs.rmSync(backup, { recursive: true, force: true });
} catch (err) {
  if (!fs.existsSync(current) && fs.existsSync(backup)) fs.renameSync(backup, current);
  fs.rmSync(staging, { recursive: true, force: true });
  throw err;
}
const ptr = { activeReleaseDir: current, version: String(process.env.WAH_MANIFEST_VERSION || payload.version || ""), sha256: String(process.env.WAH_EXPECTED_SHA || ""), entry: String(payload.entry || "adapters/copilot-worker/src/index.mjs"), supervisorEntry: String(payload.supervisorEntry || "adapters/copilot-worker/src/supervisor.mjs"), updatedAt: new Date().toISOString() };
const tmp = path.join(runtimeDir, "current.json.tmp." + process.pid);
fs.writeFileSync(tmp, JSON.stringify(ptr, null, 2) + "\n", "utf8");
fs.renameSync(tmp, path.join(runtimeDir, "current.json"));
console.log("[web-agent-hub] Extracted runtime v" + ptr.version + " (sha256=" + ptr.sha256.slice(0, 12) + ")");
'@
        if ($LASTEXITCODE -ne 0) { throw "Bundle extraction failed with exit code $LASTEXITCODE" }
    } finally {
        Remove-Item -LiteralPath $bundlePath -Force -ErrorAction SilentlyContinue
        Remove-Item Env:WAH_BUNDLE_PATH, Env:WAH_RUNTIME_DIR, Env:WAH_EXPECTED_SHA, Env:WAH_MANIFEST_VERSION -ErrorAction SilentlyContinue
    }

    $sdkDir = Join-Path $runtimeDir 'sdk-deps'
    if (-not (Test-Path -LiteralPath (Join-Path $sdkDir 'node_modules\@github\copilot-sdk\package.json'))) {
        Write-HubLog "Installing @github/copilot-sdk into $sdkDir..."
        if (-not (Test-Path -LiteralPath $sdkDir)) { New-Item -ItemType Directory -Path $sdkDir -Force | Out-Null }
        $depsPkg = Join-Path $sdkDir 'package.json'
        if (-not (Test-Path -LiteralPath $depsPkg)) { Write-Utf8NoBom -Path $depsPkg -Content '{"name":"web-agent-hub-sdk-deps","private":true,"type":"module"}' }
        $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
        if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
        if (-not $npmCmd) { throw 'npm was not found on PATH.' }
        Push-Location $sdkDir
        try {
            & $npmCmd.Source install --no-audit --no-fund --omit=dev '@github/copilot-sdk'
            if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
        } finally { Pop-Location }
    }

    $supervisorPath = Join-Path $runtimeDir 'current\adapters\copilot-worker\src\supervisor.mjs'
    $runnerContent = @"
`$ErrorActionPreference = 'Stop'
`$envPath = '$($envFile -replace "'", "''")'
if (Test-Path -LiteralPath `$envPath) {
    foreach (`$line in (Get-Content -LiteralPath `$envPath)) {
        `$t = `$line.Trim(); if (-not `$t -or `$t.StartsWith('#')) { continue }
        `$eq = `$t.IndexOf('='); if (`$eq -gt 0) { [Environment]::SetEnvironmentVariable(`$t.Substring(0, `$eq).Trim(), `$t.Substring(`$eq + 1).Trim(), 'Process') }
    }
}
& '$($nodeInfo.Path -replace "'", "''")' '$($supervisorPath -replace "'", "''")'
"@
    Write-Utf8NoBom -Path $runnerScript -Content $runnerContent
    Write-Utf8NoBom -Path $vbsLauncher -Content "Set shell = CreateObject(""WScript.Shell"")`r`nshell.Run ""powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """""" & ""$($runnerScript -replace '"', '""')"" & """""""", 0, False`r`n"

    $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsLauncher`""
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName
    Write-HubLog "Registered and started Scheduled Task '$taskName'."
    Write-HubLog 'Installation complete! If GitHub Copilot CLI is not signed in yet, run: copilot login --device-code'
}

if ($MyInvocation.InvocationName -ne '.' -and $PSBoundParameters.Count -gt 0) {
    Install-WebAgentHub @PSBoundParameters
}

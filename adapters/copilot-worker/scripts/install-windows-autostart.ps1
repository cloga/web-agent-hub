<#
.SYNOPSIS
  Registers (or updates) a completely hidden Windows Scheduled Task for the Web Agent Hub
  Copilot CLI supervisor (`adapters/copilot-worker/src/supervisor.mjs`), with zero console
  window flash and persistent log output to %USERPROFILE%\.web-agent-hub\copilot-worker.log.

.EXAMPLE
  .\adapters\copilot-worker\scripts\install-windows-autostart.ps1 -StartNow
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'WebAgentHub-CopilotWorker',
  [string]$RepoRoot = '',
  [string]$NodePath = '',
  [switch]$StartNow
)

$ErrorActionPreference = 'Stop'

if (-not $RepoRoot) {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
}
$supervisorPath = Join-Path $RepoRoot 'adapters\copilot-worker\src\supervisor.mjs'
if (-not (Test-Path $supervisorPath)) {
  throw "supervisor.mjs not found at: $supervisorPath"
}

if (-not $NodePath) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    throw 'node.exe not found in PATH. Pass -NodePath explicitly.'
  }
  $NodePath = $nodeCmd.Source
}
if (-not (Test-Path $NodePath)) {
  throw "Node executable not found at: $NodePath"
}

$stateDir = Join-Path $env:USERPROFILE '.web-agent-hub'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$logPath = Join-Path $stateDir 'copilot-worker.log'
$launcherPath = Join-Path $stateDir 'launch-copilot-worker.vbs'

# Use wscript.exe (GUI subsystem) with WshShell.Run(..., 0, True) so:
#  - Window style 0 = completely hidden (zero terminal/console window flash)
#  - WaitOnReturn = True so Task Scheduler tracks Running state and auto-restarts on crash
$vbs = @"
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "$RepoRoot"
cmd = "cmd.exe /c """"$NodePath"" ""$supervisorPath"" >> ""$logPath"" 2>&1"""
exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode
"@
[System.IO.File]::WriteAllText($launcherPath, $vbs, [System.Text.Encoding]::Default)

$action = New-ScheduledTaskAction `
  -Execute 'wscript.exe' `
  -Argument "//B //Nologo `"$launcherPath`"" `
  -WorkingDirectory $RepoRoot

$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet `
  -Hidden `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description 'Web Agent Hub Copilot CLI auto-update supervisor (hidden)' `
  -Force | Out-Null

Write-Host "[OK] Registered hidden Scheduled Task '$TaskName'"
Write-Host "     Launcher : $launcherPath"
Write-Host "     Log file : $logPath"

if ($StartNow) {
  # Stop any existing foreground or previous scheduled task instance cleanly by PID
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
  $oldProcs = Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -match 'copilot-worker\\src\\(supervisor|index)\.mjs' -and $_.ProcessId -ne $PID
  }
  foreach ($p in $oldProcs) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Seconds 1
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 3
  $task = Get-ScheduledTask -TaskName $TaskName
  $running = Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -match 'copilot-worker\\src\\(supervisor|index)\.mjs' -and $_.ProcessId -ne $PID
  }
  Write-Host "[OK] Task State: $($task.State), active node processes: $(@($running).Count)"
  if (Test-Path $logPath) {
    Write-Host '--- Recent log tail ---'
    Get-Content $logPath -Tail 8
  }
}
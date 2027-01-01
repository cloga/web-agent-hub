# Agent Onboarding & Registration Runbook

> **面向 AI Coding Agent 的可执行安装与注册说明书。**
> 在新机器上，只需把本文件（或仓库链接 `<owner>/<repo>/docs/agent-onboarding.md`）连同你在 `<hub-url>` 管理中心生成的 **节点连接信息** 一起发给该机器上的 Agent，Agent 即可按步骤自动完成安装、注册与上线验证。

Use the latest patched **Node.js 24 LTS** for onboarding. `@deepseek-ai/dsh@0.3.0-rc.4` declares `engines: ^24.22.3 || >=26.13.1`; Node 22 triggers `EBADENGINE`. Check both `node --version` and the executable used by the service.

- **Windows:** DSH Desktop (sections 1–7) or the Copilot Worker supervisor and Task Scheduler (section 8).
- **Linux / Ubuntu Server:** [systemd user services](#linux--ubuntu-server-onboarding), with optional headless DSH. Do not run the Windows PowerShell setup commands on Linux.

---

## 0. 输入参数（由管理员在 `<hub-url>` 管理中心生成）

管理员用 GitHub 登录 `<hub-url>` → 点击左下角 **「管理中心」→「Agent 节点」→「+ 添加 Agent 节点」**，获得以下 4 项参数（Token 仅展示一次）：

| 环境变量 | 说明 | 示例 |
|---|---|---|
| `DSH_HUB_URL` *(兼容旧 `WEB_AGENT_HUB_URL`)* | Hub 地址 | `<hub-url>` |
| `DSH_HUB_HOST_ID` *(兼容旧 `WEB_AGENT_HUB_HOST_ID`)* | 节点唯一 ID（字母/数字/`-`/`_`） | `dev-dsh-01`、`dev-dsh-02` |
| `DSH_HUB_HOST_TOKEN` *(兼容旧 `WEB_AGENT_HUB_HOST_TOKEN`)* | 节点专用 Token（**严禁写入 Git 或打印到日志**） | `<ONE_TIME_TOKEN_FROM_ADMIN_UI>` |
| `DSH_HUB_DISPLAY_NAME` *(兼容旧 `WEB_AGENT_HUB_DISPLAY_NAME`)* | 网页上显示的节点名称 | `开发节点 DSH` |
| `DSH_HUB_WORKSPACES_ROOT` *(可选，兼容旧 `WEB_AGENT_HUB_WORKSPACES_ROOT`)* | 成员隔离工作目录根路径 | `<workspace-root>`（或 `C:\workspaces`） |
| `DSH_HUB_PREVENT_SLEEP` *(可选，默认 `1`，兼容旧 `WEB_AGENT_HUB_PREVENT_SLEEP`)* | 阻止宿主机因空闲进入系统睡眠（允许正常熄屏/锁屏）；设为 `0` 可关闭 | `1` / `0` |
| `DSH_HUB_RELAY_ONLY` *(可选，默认 `0`，兼容全局 `WEB_AGENT_HUB_RELAY_ONLY` / 插件 `config.relayOnly`)* | 强制该节点进入 Pure Relay 纯中继模式（消息、附件与本地文件不写入云端存储；仍支持本地工作区历史实时中继回放） | `1` / `0` |

> **同机多适配器隔离规范**：DSH 插件优先使用 `DSH_HUB_*`（向后兼容旧 `WEB_AGENT_HUB_*`），Copilot Worker 严格使用 `COPILOT_HUB_*`（绝不借用 DSH 的 `HOST_ID` / `HOST_TOKEN`），一台机器可同时安全运行两个节点。

> **安全红线（执行 Agent 必须遵守）**
> 1. 永远不要把 `DSH_HUB_HOST_TOKEN` / `WEB_AGENT_HUB_HOST_TOKEN` 提交到任何仓库、日志或对话回显中。
> 2. On Windows, install using the `dsh.cmd` bundled with DSH Desktop, not a GUI button or a global shim. On headless Linux, use the installed `dsh` CLI and the `web` profile.
> 3. 重启 DSH Desktop 前必须先确认没有正在执行的活跃对话 turn；如有运行中的任务，**不要强行终止**，等待空闲或请用户确认后重启。

### Super Master 只读能力诊断

全局目录的 `agents[].sdkAvailable` / `readonlyCapable` 为三态：`true` 为有能力信号，`false` 禁止只读询问和独立验收，`null` 表示未知，不代表就绪。API 保留心跳 `controlPlane` 中的布尔 `sdkAvailable`、`readonlyCapable`、`scopedTools`，并识别 `sdkStatus=available/missing/unavailable/not-installed`；`runtimeMode` 仅说明安装来源，不能证明 SDK 可用。DSH 独立验收还要求明确的 `superMaster` 能力和 `scopedTools=true`，不会退回不受限工具执行。

现有适配器不一定上报上述字段，因此 API 也检查当前成员最近 24 小时的最多 100 条只读询问记录，以及最近 30 个独立验收会话各最后 5 条消息中的明确受限模式失败；不会读取父聊天或根据普通回复推断能力。缺 SDK / scoped tools 的节点在窗口内跳过；新运行时重启后有明确正向遥测时可提前恢复。此次云端修复不改变适配器，也不要求宿主机重启。

---

## Linux / Ubuntu Server onboarding

Use the Admin Center one-line pairing command for a new paired node, or follow the manual path below when the administrator supplied node credentials. Do not mix installers for the same adapter under one OS user: the manual installer refuses paired installations instead of starting a second worker or overwriting a user unit.

1. Use the same non-root OS account for setup, Copilot/DSH login, and the services. Install Git, the latest Node 24 LTS, and the [Copilot CLI](https://docs.github.com/en/copilot/get-started/cli-quickstart) if using Copilot. Check `copilot --version` and sign in interactively with `copilot login --device-code`. If that machine has no keychain and the CLI offers to save credentials in plaintext, only opt in if you accept the storage tradeoff; restrict access to `~/.copilot` and its `config.json`. Do not read credentials into a shell script, copy them into the Hub env file, or print them.
2. Create one Admin Center node per adapter, with distinct IDs/tokens. Create the required files locally before installation, then fill them using an editor rather than shell history. Use `KEY=value` lines understood by systemd `EnvironmentFile`, with quotes around values containing spaces. Do not use `export`, `~`, or `$HOME` in values; use absolute paths.

   ```bash
   umask 077
   install -d -m 700 "$HOME/.web-agent-hub"
   # Create only the file(s) for the selected adapters; touch preserves existing content.
   touch "$HOME/.web-agent-hub/copilot-worker.env" "$HOME/.web-agent-hub/dsh.env"
   chmod 600 "$HOME/.web-agent-hub/"*.env
   ```

   | File | Required keys | Optional workspace root |
   | --- | --- | --- |
   | `~/.web-agent-hub/copilot-worker.env` | `COPILOT_HUB_URL`, `COPILOT_HUB_HOST_ID`, `COPILOT_HUB_HOST_TOKEN`, `COPILOT_HUB_DISPLAY_NAME` | `COPILOT_HUB_WORKSPACES_ROOT` |
   | `~/.web-agent-hub/dsh.env` | `DSH_HUB_URL`, `DSH_HUB_HOST_ID`, `DSH_HUB_HOST_TOKEN`, `DSH_HUB_DISPLAY_NAME` | `DSH_HUB_WORKSPACES_ROOT` |

3. For **headless DSH** only, install `@deepseek-ai/dsh@0.3.0-rc.4` or a compatible newer DSH CLI, and configure its model provider for this OS account. Get the DSH shell `.tgz` from `<hub-url>/releases/dsh-plugin/manifest.json` (`shellTarballPath`) into a persistent local directory. Match its `sha256sum` to `shellTarballSha256` before installing into the `web` profile:

   ```bash
   dsh plugin --profile web add /absolute/path/to/dsh-web-agent-hub-VERSION.tgz
   dsh plugin --profile web list
   ```

   The headless service runs `dsh --profile web --no-open --host 127.0.0.1 --port 0`. The local Web UI only binds to loopback on an ephemeral port; the plugin connects out to the Hub. Do not open inbound ports for it.
4. From a checkout or a trusted copy of the installer, run:

   ```bash
   bash adapters/copilot-worker/scripts/install-linux-systemd.sh --hub-url 'https://hub.example' --start-now
   # Add --with-dsh to register both, or use --dsh-only --start-now for just DSH.
   ```

   The Copilot installer downloads `manifest.json` and `bundle.bin` from the Hub and verifies size and SHA-256 before atomically installing the supervisor bootstrap. Subsequent releases are handled by the supervisor, not by rerunning the installer. The installer writes user units, not system units; `--dry-run` only renders them. Omit `--start-now` to register without starting immediately. If linger is off, run `sudo loginctl enable-linger "$USER"` once and confirm `loginctl show-user "$USER" -p Linger` shows `Linger=yes`. This keeps services running after logout and starts enabled units at boot.
5. Check `systemctl --user is-active web-agent-hub-copilot-worker.service` (and/or `web-agent-hub-dsh.service`). Use `journalctl --user -u <unit> -n 50 --no-pager` locally without sharing raw logs. In Admin Center, verify a fresh heartbeat for each node and send a small test message. If only the optional quota probe is unavailable, check actual Copilot sign-in and a real turn separately; the quota message alone does not indicate sign-out. To rotate a token, edit the private env file and restart its service only after all turns are idle.

### Headless old-laptop / Ubuntu Server checklist

- **Lid:** For a ventilated, always-on laptop, add a drop-in under `/etc/systemd/logind.conf.d/` with `[Login]` and `HandleLidSwitch=ignore`. On AC or a dock, check any configured `HandleLidSwitchExternalPower=` or `HandleLidSwitchDocked=` overrides. Use logind as the lid-policy owner: don't also enable the BIOS `Block Sleep` override unless firmware specifically requires it. Reboot at an approved maintenance window and test lid close and SSH reachability.
- **Intel Wi-Fi:** If the host uses `iwlwifi` and drops connections at idle, set `options iwlwifi power_save=0` in a drop-in under `/etc/modprobe.d/`; reboot at a maintenance window and confirm `/sys/module/iwlwifi/parameters/power_save` shows `N`. Check wireless power saving separately if the network manager overrides it.
- **Root storage:** The Ubuntu Server installer may leave free extents in the root LVM volume group. Back up first; use `findmnt /`, `sudo lvs` and `sudo vgs` to confirm the actual root LV and available space. If the root LV should use all remaining space in that VG, run `sudo lvextend --resizefs -l +100%FREE /dev/<vg>/<root-lv>` with the verified LV path. Check `df -h /` afterward. Skip this if root is not on LVM or the free space is reserved.

---

## 1. 环境预检（Windows：定位内置 `dsh.cmd`）

### Windows (PowerShell)

```powershell
# 1. 查找 DSH Desktop 内置 CLI（默认路径如下）
$dshCmd = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd"
if (-not (Test-Path $dshCmd)) {
  $found = Get-Command dsh -ErrorAction SilentlyContinue
  if ($found) { $dshCmd = $found.Source }
}
if (-not (Test-Path $dshCmd)) {
  throw "未找到 DSH Desktop 内置 dsh.cmd，请先安装 DeepSeek Harness Desktop。"
}
Write-Host "Using dsh.cmd: $dshCmd"

# 2. 检查当前 desktop profile 已装插件
& $dshCmd plugin --profile desktop list
```

---

## 2. Download the DSH shell from the Hub (Windows)

Download the DSH shell from the Hub on first install or when the deployed manifest raises `minShellVersion`. Normal same-shell updates use the Hub's release bundle automatically.

```powershell
$artifactDir = "$env:USERPROFILE\.dsh\profiles\desktop\.desktop-plugin-artifacts"
New-Item -ItemType Directory -Force -Path $artifactDir | Out-Null

$hubUrl = 'https://hub.example'
$release = Invoke-RestMethod "$hubUrl/releases/dsh-plugin/manifest.json"
if ($release.shellTarballPath -notmatch '^/releases/dsh-plugin/dsh-web-agent-hub-[\w.+-]+\.tgz$') {
  throw 'The Hub release does not contain a DSH shell tarball.'
}
$tgz = Join-Path $artifactDir (Split-Path -Leaf $release.shellTarballPath)
Invoke-WebRequest "$hubUrl$($release.shellTarballPath)" -OutFile "$tgz.pending"
if ((Get-FileHash "$tgz.pending").Hash -ine $release.shellTarballSha256) {
  Remove-Item "$tgz.pending"
  throw 'DSH shell SHA-256 mismatch.'
}
Move-Item -Force "$tgz.pending" $tgz

# 核验包内必须包含 lib/index.js 与全部 lib/*.mjs
tar -tzf $tgz
```

> **备选（本地源码构建）**：如需安装尚未发布 Release 的本地改动，可进入 `<workspace-root>\web-agent-hub` 运行 `node adapters/dsh-plugin/scripts/build.mjs && node --test adapters/dsh-plugin/test/*.test.mjs`，再在 `adapters/dsh-plugin` 目录执行 `pnpm pack --pack-destination $artifactDir`（或 `npm pack --pack-destination $artifactDir`）。

预期包含以下 6 个文件：
- `package/package.json`
- `package/cordis.patch.yml`
- `package/lib/index.js`
- `package/lib/bridge.mjs`
- `package/lib/deltaBatcher.mjs`
- `package/lib/policy.mjs`

---

## 3. 安装插件到 DSH `desktop` Profile

```powershell
& $dshCmd plugin --profile desktop add $tgz
```

### 安装核验
1. 检查 `$env:USERPROFILE\.dsh\profiles\desktop\package.json`：
   - `dsh.profile.bundles` 包含 `"dsh-web-agent-hub"`
   - `dependencies` 包含 `"dsh-web-agent-hub": "file:..."`
2. 检查 `$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-web-agent-hub\lib\` 下存在 `index.js`、`bridge.mjs`、`deltaBatcher.mjs`、`policy.mjs`。
3. 确认输出中没有针对 `dsh-web-agent-hub` 的版本不兼容告警。

---

## 4. 写入节点注册环境变量与隔离工作目录

直接执行在 `<hub-url>` 管理中心复制的 4 条 `SetEnvironmentVariable` 命令（加上可选的隔离工作目录根路径）：

```powershell
[Environment]::SetEnvironmentVariable('DSH_HUB_URL', '<hub-url>', 'User')
[Environment]::SetEnvironmentVariable('DSH_HUB_HOST_ID', '<HOST_ID>', 'User')
[Environment]::SetEnvironmentVariable('DSH_HUB_HOST_TOKEN', '<HOST_TOKEN>', 'User')
[Environment]::SetEnvironmentVariable('DSH_HUB_DISPLAY_NAME', '<DISPLAY_NAME>', 'User')

# 推荐：设置根目录，按成员 workspace key 自动隔离子目录
$wsRoot = '<workspace-root>' # 例如 "$env:USERPROFILE\workspaces"
New-Item -ItemType Directory -Force -Path $wsRoot | Out-Null
[Environment]::SetEnvironmentVariable('DSH_HUB_WORKSPACES_ROOT', $wsRoot, 'User')
```

> **原理说明**：写入 `User` 级环境变量后，**新启动**的 DSH Desktop 进程会自动继承这些变量；`dsh-web-agent-hub` 插件启动后会自动调用：
> - `POST /api/hosts/heartbeat`（向云端注册在线状态、名称、模型）
> - `POST /api/pubsub/negotiate`（换取最小权限 Web PubSub WSS 地址并保持纯出站长连接）

---

## 5. 上线前免重启直连冒烟验证（验证 Token & 注册通路）

在重启 DSH Desktop 之前，可以先用一次轻量级心跳请求验证 Token 是否有效（不会输出 Token 明文）：

```powershell
$hubUrl  = if ([Environment]::GetEnvironmentVariable('DSH_HUB_URL', 'User')) { [Environment]::GetEnvironmentVariable('DSH_HUB_URL', 'User') } else { [Environment]::GetEnvironmentVariable('WEB_AGENT_HUB_URL', 'User') }
$hostId  = if ([Environment]::GetEnvironmentVariable('DSH_HUB_HOST_ID', 'User')) { [Environment]::GetEnvironmentVariable('DSH_HUB_HOST_ID', 'User') } else { [Environment]::GetEnvironmentVariable('WEB_AGENT_HUB_HOST_ID', 'User') }
$token   = if ([Environment]::GetEnvironmentVariable('DSH_HUB_HOST_TOKEN', 'User')) { [Environment]::GetEnvironmentVariable('DSH_HUB_HOST_TOKEN', 'User') } else { [Environment]::GetEnvironmentVariable('WEB_AGENT_HUB_HOST_TOKEN', 'User') }
$name    = if ([Environment]::GetEnvironmentVariable('DSH_HUB_DISPLAY_NAME', 'User')) { [Environment]::GetEnvironmentVariable('DSH_HUB_DISPLAY_NAME', 'User') } else { [Environment]::GetEnvironmentVariable('WEB_AGENT_HUB_DISPLAY_NAME', 'User') }

$headers = @{
  'X-Hub-Host-Token' = $token
  'X-Hub-Host-Id'    = $hostId
  'Content-Type'     = 'application/json'
}
$body = @{
  displayName = $name
  adapterType = 'dsh'
  machine     = $env:COMPUTERNAME
  status      = 'online'
  version     = '0.2.3'
} | ConvertTo-Json

$hb = Invoke-RestMethod -Method Post -Uri "$hubUrl/api/hosts/heartbeat" -Headers $headers -Body $body
Write-Host "Heartbeat OK: hostId=$($hb.host.hostId), lastSeenAt=$($hb.host.lastSeenAt)"

$neg = Invoke-RestMethod -Method Post -Uri "$hubUrl/api/pubsub/negotiate" -Headers $headers -Body '{}'
Write-Host "Negotiate OK: mode=$($neg.mode), group=$($neg.hostGroup)"
```

- 预期输出：
  - `Heartbeat OK: hostId=<HOST_ID>, lastSeenAt=...`
  - `Negotiate OK: mode=webpubsub, group=host:<HOST_ID>`
- 若返回 `401 Unauthorized`：说明 Token 已轮换、节点 ID 不匹配或节点已在管理中心被删除。

---

## 6. 空闲重启 DSH Desktop 使插件正式生效

1. 检查当前是否正在运行 DSH Desktop：
   ```powershell
   Get-Process -ErrorAction SilentlyContinue |
     Where-Object { $_.ProcessName -match 'DeepSeek Harness' } |
     Select-Object Id, ProcessName, MainWindowTitle
   ```
2. **如无正在执行的活跃对话 turn**，退出并重新启动 DSH Desktop，使其加载最新的用户级环境变量与 `dsh-web-agent-hub` 插件。
3. 重启后回到 `<hub-url>` → **管理中心 → Agent 节点**，确认该节点状态变为 **绿点「在线」** 且心跳时间持续刷新。

---

## 7. 常用运维（轮换 Token / 升级插件 / 卸载）

- **轮换 Token**：在 `<hub-url>` 管理中心点击节点旁的 **「轮换Token」** → 重新运行第 4 步更新 `WEB_AGENT_HUB_HOST_TOKEN` → 空闲重启 DSH Desktop。
- **升级插件**：在本仓库 `git pull` 后，重新执行第 2 步和第 3 步（`dsh.cmd plugin --profile desktop add <new.tgz>`）→ 空闲重启 DSH Desktop。
- **下线/卸载节点**：
  1. 在 `<hub-url>` 管理中心删除该 Agent 节点（立即吊销 Token）。
  2. 本机执行：
     ```powershell
     & $dshCmd plugin --profile desktop remove dsh-web-agent-hub
     [Environment]::SetEnvironmentVariable('WEB_AGENT_HUB_HOST_TOKEN', $null, 'User')
     ```

---

## 8. GitHub Copilot CLI / SDK onboarding (Windows)

> **安全边界与防冲突原则**
> 1. 仅建议在**纯个人家用机**启用，并在 `<hub-url>` 管理中心将该节点权限设为 **仅管理员（`owner`）**；请勿把含 `workiq` 或公司账号的工作机桥接到个人云端。
> 2. **使用专用 `COPILOT_HUB_*` 环境变量**（兼容回退 `WEB_AGENT_HUB_*`）：这样当同一台电脑同时装有 DSH Desktop 插件（使用 `WEB_AGENT_HUB_*`）时，两个节点完全隔离、不会互抢 `HOST_ID`。
> 3. **严禁**打印、日志记录或提交 `COPILOT_HUB_HOST_TOKEN`。

### 8.1 Prerequisites: Node 24 LTS and independent Copilot CLI login

> **注意**：GitHub Copilot Desktop App 仅在 App 会话内临时注入 `GH_TOKEN`，**不会**持久化给外部独立进程。因此计划任务后台运行的 `copilot.exe` 必须满足：
> 1. Use the latest **Node.js 24 LTS**; on machines with multiple installs, make sure the task uses that executable.
> 2. 已找到 `copilot.exe`（若不在 `PATH` 中，可自动定位 Copilot SDK 内置二进制并写入 `COPILOT_CLI_BIN`）；
> 3. 已完成**独立 Copilot CLI 登录**（`~/.copilot/config.json` 中 `logged_in_users` 非空，或用户级环境变量存在 `COPILOT_GITHUB_TOKEN`/`GH_TOKEN`）。

```powershell
# 1. Find Node 24 LTS (check PATH and the Node executable bundled with pnpm).
$nodeCandidates = @(
  (where.exe node 2>$null),
  "$env:LOCALAPPDATA\pnpm\bin\node.EXE"
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

$node24 = $null
foreach ($cand in $nodeCandidates) {
  $ver = (& $cand -v 2>$null).Trim()
  if ($ver -match '^v24\.') {
    $node24 = $cand
    Write-Host "Using Node $ver : $node24"
    break
  }
}
if (-not $node24) { throw 'Install the latest Node.js 24 LTS first.' }

# 2. 查找 Copilot CLI（PATH 优先，否则回退到 Copilot App / SDK 内置最新 copilot.exe）
$copilotCmd = Get-Command copilot -ErrorAction SilentlyContinue
$copilotExe = if ($copilotCmd) { $copilotCmd.Source } else {
  Get-ChildItem "$env:LOCALAPPDATA\github-copilot-sdk\cli" -Filter "copilot.exe" -Recurse -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $copilotExe -or -not (Test-Path $copilotExe)) {
  throw "未找到 copilot.exe，请先安装 GitHub Copilot CLI。"
}
& $copilotExe --version
if (-not $copilotCmd) {
  [Environment]::SetEnvironmentVariable('COPILOT_CLI_BIN', $copilotExe, 'User')
  Write-Host "已写入用户级 COPILOT_CLI_BIN = $copilotExe"
}

# 3. 独立登录态硬检查（不采信 Copilot App 进程临时注入的 GH_TOKEN）
$cfgPath = "$env:USERPROFILE\.copilot\config.json"
$hasConfigLogin = $false
if (Test-Path $cfgPath) {
  try {
    $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
    $users = if ($cfg.loggedInUsers) { $cfg.loggedInUsers } elseif ($cfg.logged_in_users) { $cfg.logged_in_users } else { @() }
    $hasConfigLogin = (($users.Count -gt 0) -or [bool]$cfg.lastLoggedInUser -or [bool]$cfg.last_logged_in_user)
  } catch {}
}
$hasUserToken = [bool](
  [Environment]::GetEnvironmentVariable('COPILOT_GITHUB_TOKEN', 'User') -or
  [Environment]::GetEnvironmentVariable('GH_TOKEN', 'User') -or
  [Environment]::GetEnvironmentVariable('GITHUB_TOKEN', 'User')
)
if (-not $hasConfigLogin -and -not $hasUserToken) {
  Write-Warning "Copilot CLI 尚未完成独立 OAuth 登录（后台计划任务会报 Authentication required）。"
  Write-Host "请用户本人在终端执行一次登录授权后继续："
  Write-Host "  & `"$copilotExe`" login"
  throw "Copilot CLI auth required before onboarding."
}
Write-Host "Copilot CLI auth check OK."
```

### 8.2 克隆/更新仓库与单测

```powershell
# 如尚未克隆：gh repo clone <owner>/<repo> "$env:USERPROFILE\web-agent-hub"
Set-Location "$env:USERPROFILE\web-agent-hub"
git pull --ff-only

# Run the Copilot Worker unit tests.
node --test adapters/copilot-worker/test/*.test.mjs

# 可选（推荐，联网机执行）：安装官方 @github/copilot-sdk；离线机可跳过，运行时自动降级到零依赖 `copilot --acp`
npm --prefix adapters/copilot-worker install --no-audit --no-fund
```

### 8.3 写入专用 `COPILOT_HUB_*` 环境变量

在 `<hub-url>` → **管理中心 → Agent 节点** 新建类型为 **`Copilot CLI`** 的节点（如 `dev-copilot-01`），权限仅勾管理员，执行生成的 4 条命令：

```powershell
[Environment]::SetEnvironmentVariable('COPILOT_HUB_URL', '<hub-url>', 'User')
[Environment]::SetEnvironmentVariable('COPILOT_HUB_HOST_ID', '<HOST_ID>', 'User')
[Environment]::SetEnvironmentVariable('COPILOT_HUB_HOST_TOKEN', '<HOST_TOKEN>', 'User')
[Environment]::SetEnvironmentVariable('COPILOT_HUB_DISPLAY_NAME', '<DISPLAY_NAME>', 'User')
```

可选调优环境变量（均自带安全默认值）：
- `COPILOT_WORKER_ENGINE`：`sdk`（默认，缺失时自动降级 `acp`）/ `acp` / `cli`（推荐在各宿主机安装 `@github/copilot-sdk`，避免回退 ACP 导致非图片附件无法原生透传，且 `copilot --acp` 与 DSH Cordis 均不暴露 Copilot 原生 `autopilot` 会话模式切换）
- `COPILOT_WORKER_AUTOPILOT_MAX_CONTINUES`: `0–50`, default `5` for ordinary autopilot turns. With SDK v4 or the CLI engine, Hub-owned turns with `executionMode=autopilot` can use native Copilot autopilot when not restricted by read-only, no-tools, or interactive wrapping. Externally attached Copilot Desktop sessions keep their own native mode. Set `0` to disable automatic continuations.
- Super Master foreground turns in `autopilot` and main-session background wakes use native SDK autopilot with the same configurable continuation cap (default `5`). Ordinary queued messages wait, and native autopilot receives neither the 150-second soft wrap nor backlog reminders. Stop aborts the current turn; explicit text Steer can redirect the active native SDK turn without changing its permissions. Local read-only tool restrictions and the hard turn lease remain in force. `hitl` and `readonly` foreground turns use interactive mode on the same warm session when its tool configuration is unchanged. An SDK that cannot verify mode and set the continuation cap falls back to interactive. DSH Cordis and ACP keep their existing read-only and FIFO behavior.
- If the SDK does not accept a Super Master Steer, the message runs in FIFO order without interrupting the next turn. Accepted Steers settle with the parent on success, failure, or timeout. If a parent receipt lacks that confirmation or a bound background wake retires without a receipt, heartbeat recovery clears the inactive Steer only after repeated idle observations. Pending delivery, separately running turns, and the original user instructions are preserved.
- `COPILOT_WORKER_SOFT_WRAP_UP_MS`：默认 `0`（关闭），不会因回合已运行 30 分钟向对话注入一条用户消息。仅显式设为正数时，普通 SDK 回合才会发送一次软收尾提示（可能显示为用户消息）；接受 `0` 到 `2147483647` 的有限毫秒值，超出范围或非有限值会报错。空闲超时、活性续租、硬顶和手动停止不受影响。
- `COPILOT_WORKER_MAX_TURN_TIMEOUT_MS`：互动单聊默认 `0`（无壁钟硬顶）；自动工单等保留 60 分钟默认硬顶。正值显式开启硬顶，不低于基础预算。SDK/ACP/CLI 的流式输出、工具进展、在途工具和人工审批可续租；无进展且无在途工具或审批时仍按空闲预算回收。`COPILOT_WORKER_TOOL_STALL_TIMEOUT_MS` 控制静默工具回收阈值：互动回合默认 45 分钟（`2700000`），自动工单默认 20 分钟（`1200000`），设为 `0` 可关闭本地静默工具看门狗；若静默工具的子进程树仍有活跃 CPU 进展，租约会自动续期至最高 90 分钟硬顶（与 Hub 90 分钟兜底对齐）。
- `COPILOT_WORKER_DRAIN_HARD_CAP_MS`：热升级旧进程默认最多排空 60 分钟（`3600000`，有效范围为 `1` 至 `2147483647` 的整数，原有 `0` 配置需移除）。所有活跃回合连续 30 分钟无进展且不在等待人工审批时提前回收，在途工具本身不算进展。审批不延长硬上限；旧进程退出后才释放对应会话。Hub 端历史会话保护期独立固定为 60 分钟，延长本机上限不会延长云端保护期。
- 优雅重启保留部分输出和结构化中断回执。只有后端已登记、可复原且能证明未调用工具的普通单聊才进入一次受限重放；未知、已调用工具或已取消的回合不会盲目重放。
- `COPILOT_CLI_BIN`：指定新版 `copilot` 可执行文件路径（避免旧版内置 runtime 无法复用桌面端 OAuth 凭据）
- `COPILOT_HUB_WORKSPACES_ROOT`：显式指定宿主机真实工作根目录（避免回落到 worker 运行目录导致 `file.fetch` 拦截外部交付文件）
- `COPILOT_HUB_RELAY_ONLY` *(可选，默认 `0`，兼容全局 `WEB_AGENT_HUB_RELAY_ONLY`)*：设为 `1` 强制该节点启用 Pure Relay 纯中继模式（消息、附件与本地文件均不落盘到云端存储；若只想对单个新对话开启，可直接在 Web 端输入框 `⋯` 菜单中勾选「Pure Relay 纯中继」）
- `COPILOT_WORKER_OWNER_ONLY`：默认 `1`（仅允许 `owner`）
- `COPILOT_WORKER_DISABLE_BUILTIN_MCPS`：`ownerOnly` 节点默认启用内置 MCP（如 WorkIQ）及 `~/.copilot/mcp-config.json`；显式设为 `1` 可强制隔离内置 MCP（非 `ownerOnly` 共享节点默认隔离）。若远程 OAuth MCP 需重新认证，可直接在 Web 端点击「Sign in」并通过 Loopback 回调接力完成认证。
- `COPILOT_WORKER_SKILL_DIRS`：额外加载的 Skill 目录列表（Windows 用 `;`、macOS/Linux 用 `:` 分隔），默认自动加载 `~/.copilot/skills`（含 `turing-artifact-publish` 等本地 Skill）
- `COPILOT_WORKER_CONFIG_DIR`：指定独立配置目录以隔离个人/工作 MCP
- `COPILOT_WORKER_REPO_FILTER`：只同步匹配指定仓库名的本地 `~/.copilot/session-state/` 会话

单聊重连时，Copilot 历史回放不会把工具调用前的进度文字显示成独立回复。若回合结束或中断且没有最终回复，则保留最后一段进度作为回退。历史回放与 Hub 已保存的同一条回复合并时，以 Hub 的用时、工具计数和附件为准。DSH 不读取 Copilot 的 `events.jsonl`，但使用相同的网页单聊合并规则。

宿主机排空更新期间也会为仍在执行的会话回放可读的原生历史。网页若先收到 Hub 回合的运行状态、尚未收到本轮提问（包括插队提问），会标明「本轮提问尚未同步」；收到对应的已保存消息后，执行轨迹会归到该提问，不会另造一条气泡。

### 8.4 启动前直连冒烟验证（不输出 Token）

```powershell
$hubUrl = [Environment]::GetEnvironmentVariable('COPILOT_HUB_URL', 'User')
$hostId = [Environment]::GetEnvironmentVariable('COPILOT_HUB_HOST_ID', 'User')
$token  = [Environment]::GetEnvironmentVariable('COPILOT_HUB_HOST_TOKEN', 'User')
$name   = [Environment]::GetEnvironmentVariable('COPILOT_HUB_DISPLAY_NAME', 'User')

$headers = @{
  'X-Hub-Host-Token' = $token
  'X-Hub-Host-Id'    = $hostId
  'Content-Type'     = 'application/json'
}
$body = @{ displayName = $name; adapterType = 'copilot-cli'; machine = $env:COMPUTERNAME; status = 'online'; version = '0.2.3' } | ConvertTo-Json

$hb  = Invoke-RestMethod -Method Post -Uri "$hubUrl/api/hosts/heartbeat" -Headers $headers -Body $body
$neg = Invoke-RestMethod -Method Post -Uri "$hubUrl/api/pubsub/negotiate" -Headers $headers -Body '{}'
Write-Host "Heartbeat OK: hostId=$($hb.host.hostId), displayName=$($hb.host.displayName)"
Write-Host "Negotiate OK: mode=$($neg.mode), group=$($neg.hostGroup)"
```

### 8.5 后台启动、自动更新与开机自启（Windows）

推荐使用内置守护进程 `supervisor.mjs` 启动：
- 子进程异常退出时自动指数退避重启；
- 配置 HTTP release URL 时默认每 5 分钟检查发行包，Worker 按 By-Turn Drain 更新；显式 Git 模式仍只在工作区干净且 Worker 空闲时 `git pull --ff-only`。
- 从 Copilot Worker 0.2.54 起，入口内置常驻 Trampoline，外层 PID 不变，无需改 VBS/计划任务。受托 Supervisor 检测自身内容变化，等待所有 draining Worker 退出并实时确认当前 Worker 的活跃/排队数均为零后，以退出码 `75` 交接。
- `COPILOT_WORKER_REPO_ROOT` 保留宿主 checkout 的 SDK/node_modules 定位；自定义宿主路径时应显式设置。HTTP `current.json` 保存当前/上一版 Supervisor 入口；新版 Supervisor 在 15 秒内连续异常退出 3 次会回滚或跳过损坏 release，60 秒内 5 次交接会退避。
- 目录控制面提供 `supervisorVersion`、12 位 `supervisorSha`、`supervisorAutoUpdateCapable`、`pendingSupervisorUpgrade`。旧 Worker 缺失字段表示未知；未由 Trampoline 托管的 Supervisor 只报告待更新，不自行退出。
- 已运行的旧 Supervisor 不可能替换其内存中的启动逻辑，需安排一次**所有对话排空后的授权重启**以启用新引导；之后 Supervisor 自更新全自动。本次发布不会修改或重启宿主机服务。
- 可选环境变量：`COPILOT_WORKER_AUTO_UPDATE=0`（关闭自动更新）、`COPILOT_WORKER_UPDATE_INTERVAL_MS`（检查间隔毫秒，默认 `300000`）、`COPILOT_WORKER_UPDATE_BRANCH`（默认 `main`）。

```powershell
# 查看是否已在运行
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like '*copilot-worker*' } |
  Select-Object ProcessId, CommandLine

# 后台独立启动（推荐：含自动更新与空闲重启）
$script = Join-Path $env:USERPROFILE 'web-agent-hub\adapters\copilot-worker\src\supervisor.mjs'
Start-Process -FilePath $node24 -ArgumentList "`"$script`"" -WindowStyle Hidden
```

To start at Windows sign-in, run the installer from the checkout with `$node24` from step 8.1. Confirm the host is idle before using `-StartNow` on an existing worker.

```powershell
.\adapters\copilot-worker\scripts\install-windows-autostart.ps1 -NodePath $node24 -StartNow
Get-ScheduledTask -TaskName 'WebAgentHub-CopilotWorker'
```

启动后打开 `<hub-url>` 刷新，确认该节点显示 **绿点「在线」** 即可直接对话。

---

## 9. 宿主机防休眠与合盖不睡眠配置（Windows）

为保证手机随时远程连回家里电脑，建议采用 **「插件级防休眠 + Windows 接通电源（AC）不睡眠」** 双重保障：

1. **插件级自动防休眠（已内置）**：`dsh-web-agent-hub` 启动后默认运行跨平台 `SleepInhibitor`（Windows 调用 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`，macOS 调用 `caffeinate -i -w`，Linux 调用 `systemd-inhibit --what=idle`），阻止空闲自动睡眠且**允许显示器正常熄屏/锁屏**。如需关闭可设 `WEB_AGENT_HUB_PREVENT_SLEEP=0`。
2. **Windows 宿主机系统级配置（推荐，支持合盖不睡 + 只开 Copilot App 也不睡）**：
   - **安全原则**：**仅修改「接通电源（AC）」策略**，保留「使用电池（DC）」的自动睡眠与合盖睡眠，避免笔记本拔电装包后闷热耗电；显示器依然按原设置自动熄屏省电。

```powershell
# 1. 仅设置「接通电源（AC）」时空闲不睡眠 + 合盖不采取任何操作（0 = Do nothing）
powercfg /change standby-timeout-ac 0
powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
powercfg /setactive SCHEME_CURRENT

# 2. 核验当前生效值（预期 AC Power Setting Index 均为 0x00000000）
powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE | Select-String -Pattern "AC Power Setting Index|DC Power Setting Index|当前交流电源设置索引|当前直流电源设置索引"
powercfg /query SCHEME_CURRENT SUB_BUTTONS LIDACTION | Select-String -Pattern "AC Power Setting Index|DC Power Setting Index|当前交流电源设置索引|当前直流电源设置索引"
```

> **回退默认电源策略**（如需恢复接电源 30 分钟睡眠 + 合盖睡眠）：
> ```powershell
> powercfg /change standby-timeout-ac 30
> powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 1
> powercfg /setactive SCHEME_CURRENT
> ```

---

## 附：直接发给新机器 Agent 的一句话指令模板

### 模板 A：安装并注册 DSH Desktop 插件节点

```text
Read <onboarding-doc-url> (or clone <owner>/<repo>) and use Node 24 LTS.
Follow the Windows DSH Desktop steps or the Linux headless DSH web profile and systemd user service steps. Verify a heartbeat and a test turn.
以下是管理中心生成的节点配置：
- DSH_HUB_URL: <hub-url>
- DSH_HUB_HOST_ID: <填节点ID>
- DSH_HUB_HOST_TOKEN: <填一次性Token>
- DSH_HUB_DISPLAY_NAME: <填节点显示名>
注意：不要打印或提交 Token；如果 DSH Desktop 正在执行任务，不要强行重启，等我确认。
```

### 模板 B：安装并启动 GitHub Copilot CLI / SDK 节点

```text
Read <onboarding-doc-url> (or clone <owner>/<repo>) and use Node 24 LTS.
Use the Windows Task Scheduler or the Linux installer with systemd --user and a private EnvironmentFile. Verify a heartbeat and a test turn.
以下是管理中心生成的节点配置：
- COPILOT_HUB_URL: <hub-url>
- COPILOT_HUB_HOST_ID: <填节点ID>
- COPILOT_HUB_HOST_TOKEN: <填一次性Token>
- COPILOT_HUB_DISPLAY_NAME: <填节点显示名>
注意：使用专用 COPILOT_HUB_* 变量避免与 DSH 冲突；严禁打印或提交 Token。
```

## Capability discovery and operational metadata

Both host adapters publish cached toolchain readiness without blocking heartbeats.
`toolchains.dotnet` reports the newest installed SDK as `major.minor` (or `null`);
`toolchains.playwright` reports an existing package version or `false`. Playwright
discovery checks local/global package locations and up to 32 npx cache directories;
it never runs npx or installs packages. Package availability does not guarantee a
browser binary is installed. Command probes have an 800 ms timeout.

Git transport and GitHub API readiness are separate:
`workspaces[].git.canGitPush` follows repository push health, while
`controlPlane.ghPrOwners` lists successfully authenticated GitHub CLI accounts.
`controlPlane.canCreatePr` requires noninteractive authenticated CLI readiness;
`workspaces[].git.canCreatePr` additionally requires the effective active CLI
identity (`toolchains.gh`) to match the repository owner. Stored inactive accounts
remain visible in `ghPrOwners` but do not qualify a workspace for PR routing;
an authorized account selection and a fresh probe are required first.
This capability rollout requires Copilot Worker or DSH 0.2.58.
An SSH-only node reports `ssh_push_only_no_gh_pr` and must not receive an autonomous
PR/CI/merge task without an explicit handoff to a PR-capable node. Telemetry is a
routing signal, not proof of repository permissions or successful delivery.

Owners can configure persistent operational labels with
`PATCH /api/agents/manage/{agentId}`, for example:

```json
{"roles":["readonly","verifier","ci"],"mutedDefects":["gh_unauth:alice"]}
```

Each array accepts at most 16 labels, each 1–96 ASCII letters/digits or `_.:-`
(starting with a letter/digit). Omitted arrays preserve previous values; `[]`
clears them. Labels persist in the Azure Table agent record and cannot be
overridden by a heartbeat. They describe operations, never grant permissions.
The daily platform patrol preset reads these labels and suppresses exact muted
defect keys; consumers must not infer broader suppressions from a role label.
The proactive scanner also suppresses exact `unhealthy_host` defect keys such as
`sdk_unavailable`, `push_blocked`, `mcp_error`, and `host_update`. Muting host
health does not suppress work-order timeouts, stalled verification, decision
signals, or runtime anomaly evidence. Heartbeat labels cannot override owner
configuration; clearing `mutedDefects` restores matching health findings.

`GET /api/super-master/directory` stays below the 25,000-byte UTF-8 ceiling by
enforcing the stricter tool limit (under 16,000 bytes including the adapter
envelope). When over budget, it rolls up `queued_blocked` pointers before
trimming host metadata: archived phases first, then other sessions before the
requesting Super Master session, oldest entries first within each tier.
`queuedWorkOrdersCompacted` marks the roll-up; `queuedBlockedSummary.total`
counts visible blocked-queue entries before compaction, `omitted` counts the
rolled-up pointers, and `byRoom` breaks down the total for up to eight rooms
with the remainder in `otherRoomOrders`. The queue roll-up does not remove
running, verification or human-decision pointers. `queuedBlockedReconciled` counts separately
the closed, replaced or confirmed-merged queue entries excluded from the
directory. The queue sweep retires permanently blocked orders and never
dispatches queued orders from an archived Super Master phase. It marks those
orders `blocked`, or `cancelled` when already superseded, preserving the reason
and cancelling outstanding follow-ups. Re-dispatch intentional work in the
active phase. Use `get_task_status` with `status: "queued_blocked"` (or
`GET /api/sessions/{sessionId}/work-orders?status=queued_blocked`) to list only
the remaining blocked queue; retired records remain available in history. The
directory itself does not write to the ledger or query GitHub for missing PR evidence.

If still over budget, the directory trims terminal history (15 → 5 → 0), work-order
summaries/static policy actions, then group/schedule/session metadata, before
compacting agent cards. Under heavier pressure `directoryTelemetryCompacted`
marks reduced probes, boolean toolchain readiness and omitted load samples.
The directory can then cap pointers, prioritizing human decisions, verification,
running orders and the blocked queue, in that order. `activeWorkOrdersTruncated`
and `activeWorkOrdersTotalCount` mark when to query `get_task_status` for the
full ledger. If larger host cards leave no room for even the top pointer, the
directory tries minimal host cards first. Compact cards preserve host identity,
turn/queue counts, machine group and workspace Git/PR routing. Legacy `view=ledger` / `compact=1`
intentionally omit discovery. The API returns `413 DIRECTORY_BUDGET_EXCEEDED`
only if minimum routing metadata for all visible hosts cannot fit.
The lead-triage directory enforces the same strict 16,000-byte tool limit,
including the adapter wrapper.

Both card shapes include only ACL-visible host telemetry: `queuedTurnsCount`
is a non-negative integer or `null` for missing, invalid or offline readings.
`loadSummary` reports `cpuPct` and `memoryPct` in 10% buckets (or `"unknown"`).
It also reports `diskFreePct` and `diskFreeGb` (GiB available to the adapter on
the first measurable workspace volume, falling back to the home volume), and
`orphanWorktreesCount`, a bounded count of Git-prunable entries in the managed
and Copilot worktree roots. The worktree probe is read-only and does not
report local paths. These three measurements
are `null` when unavailable. `freshness` is `"fresh"` when at least one
measurement is valid; offline hosts and samples older than 60 seconds have
unknown load. The optional `machineGroupId` is an opaque identifier scoped to
this Hub origin; it neither grants host access nor reports other members.

For new direct implementation/refactor or read-only orders, Super Master can pass
`projectRepo` and up to eight `candidateHostIds` with the task-specific tools
already checked. The Hub filters by host/workspace ACLs, toolchain and
execution readiness, then ranks by physical-machine pressure. Read-only orders
can use a matching workspace without GitHub login or push/PR readiness; write
orders still require verified push and PR capability. The `dispatch_task` tool and dispatch API
accepts `requiredToolchains: ["az", "playwright"]` (either or both) with a candidate
list. These are tool availability checks, not authorization to access Azure
or a browser target, and carry over to dequeue and automatic reassignment.
If no authorized matching candidate has the required tools, dispatch returns
`NO_QUALIFIED_ROUTING_HOST` instead of waiting for capacity. A tool-ready
candidate that is temporarily unavailable can still make the order eligible
for capacity wait.

The directory shows `copilotAuthStatus` and `authDegraded` separately from
`online`. A Copilot CLI runtime reporting `signed_out` is excluded from
automatic placement and has the `auth.hub/copilot-signed-out` taint even if its
heartbeat is current. The Hub can also infer sign-out from an authenticated
turn failure, including from older workers. An omitted or `unknown` login
status never clears a sign-out; a successful turn or an `authenticated`
heartbeat does. This clears the host taint, not independent review history
or other capability checks. A DSH runtime on the same machine is unaffected.

Fresh memory usage at or above 90% yields
`memory_high`; disk at or below 5% free or below 2 GiB free yields `disk_low`.
Both yield `critical`; otherwise pressure is `none`. Candidate work orders
prefer a non-saturated eligible node; an explicit `targetHostId` can still
reach a saturated host for diagnostics. The Hub counts active and queued work across visible
sibling nodes but takes the maximum fresh CPU and memory sample per machine
instead of adding them. Missing/stale load and missing queue depth are not
idle observations. Placement uses the latest heartbeat; it does not promise
atomic coordination between concurrent dispatches. On one machine, stagger
heavy work. Explicit host targets still use `targetHostId`. A timeout
continuation may keep its original host for a host-recorded, unpushed
checkpoint only when capability checks and readiness ranking still permit it.

The Hub records `updateAvailableSince` on the first heartbeat below the
recommended release and clears it on convergence (including the bundle digest
when reported). The directory and Daily Proactive show `updateLagHours` and
flag `updateStale` after 24 hours. Daily Proactive also reports sustained update
lag, resource pressure, five or more detected orphan worktrees, failed Git
discovery on visible Git workspaces, and push warnings from GitHub auth. Managed
checkouts and local `.git` directory or worktree-file markers can establish
Git presence even when the binary cannot provide repository metadata.
These warnings do not authorize login, cleanup, upgrades, or restarts.

Concurrency guardrail (2026-12-17): DSH and Copilot do not cap cross-session
turns by default. Hub still applies physical resource protection, including the
memory-pressure taint at 90% RAM. To opt in to a cap per bridge runtime, set
`WEB_AGENT_HUB_MAX_CONCURRENT_TURNS` (`1`–`64`) in the adapter environment.
The cap includes preparation. Only when it is set can trusted interactive starts
use `WEB_AGENT_HUB_INTERACTIVE_OVERFLOW_SLOTS` (default `1`, range `0`–`4`).
Without a cap, heartbeat `queuedTurnsCount` is `0`; local session queues do not
signal host congestion.

Session/participant ordering and Stop while queued still apply. The adapter
bounds its local queues with `WEB_AGENT_HUB_MAX_QUEUED_TURNS` (default `64`,
range `1`–`128`) and reports `HOST_CAPACITY_EXCEEDED` before running an overflow
turn. In-place Steer does not need another slot. These settings are not
machine-wide locks across adapters or overlapping update generations.

Freshness guardrail (2026-12-16): The directory checks freshness after reading
the heartbeats and tolerates a writer clock up to 5 seconds ahead without
reducing the sample's age at write.

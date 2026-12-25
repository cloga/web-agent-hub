#!/usr/bin/env bash
set -euo pipefail

# Web Agent Hub one-line installer for Linux & macOS.
HUB_URL="${WEB_AGENT_HUB_URL:-}"
PAIR_CODE=""
ADAPTER="copilot-cli"
DISPLAY_NAME=""
HOST_ID=""
MODE="install"
PURGE=0
DRY_RUN=0

BASE_DIR="${HOME}/.web-agent-hub"
RUNTIME_DIR="${BASE_DIR}/runtime"
COPILOT_ENV_FILE="${BASE_DIR}/worker.env"
DSH_ENV_FILE="${BASE_DIR}/dsh-worker.env"
OS_NAME="$(uname -s)"

log() { printf '[web-agent-hub] %s\n' "$*"; }
warn() { printf '[web-agent-hub] WARNING: %s\n' "$*" >&2; }
die() { printf '[web-agent-hub] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Web Agent Hub Installer (Linux & macOS)

Usage:
  install.sh --hub <url> --code <pairingCode> [--adapter copilot-cli|dsh] [--name <name>] [--host-id <id>]
  install.sh --status [--hub <url>]
  install.sh --uninstall [--adapter copilot-cli|dsh] [--purge]

Options:
  --hub <url>          Hub base URL (https://... or http://localhost...)
  --code <pairingCode> One-time pairing code from Admin Console
  --adapter <name>     copilot-cli (default) or dsh
  --name <name>        Optional host display name
  --host-id <id>       Optional explicit host ID
  --status             Print Node, env, runtime, service, and /api/health status
  --uninstall          Stop/remove service and ~/.web-agent-hub/runtime
  --purge              With --uninstall, also remove ~/.web-agent-hub/*.env
  --dry-run            Validate arguments and print planned actions only
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub)       [[ $# -ge 2 ]] || die "--hub requires a value"; HUB_URL="$2"; shift 2 ;;
    --code)      [[ $# -ge 2 ]] || die "--code requires a value"; PAIR_CODE="$2"; shift 2 ;;
    --adapter)   [[ $# -ge 2 ]] || die "--adapter requires a value"; ADAPTER="$2"; shift 2 ;;
    --name)      [[ $# -ge 2 ]] || die "--name requires a value"; DISPLAY_NAME="$2"; shift 2 ;;
    --host-id)   [[ $# -ge 2 ]] || die "--host-id requires a value"; HOST_ID="$2"; shift 2 ;;
    --status)    MODE="status"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --purge)     PURGE=1; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -h|--help)   usage; exit 0 ;;
    *)           die "Unknown argument: $1 (use --help for usage)" ;;
  esac
done

[[ "$ADAPTER" == "copilot-cli" || "$ADAPTER" == "dsh" ]] || die "Invalid --adapter '$ADAPTER' (expected copilot-cli or dsh)."

read_saved_hub_url() {
  [[ -f "$1" ]] || return 0
  awk -F= -v k="$2" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$1" 2>/dev/null || true
}

if [[ -z "$HUB_URL" ]]; then
  [[ "$ADAPTER" == "dsh" ]] && HUB_URL="$(read_saved_hub_url "$DSH_ENV_FILE" "DSH_HUB_URL")"
  [[ -z "$HUB_URL" ]] && HUB_URL="$(read_saved_hub_url "$COPILOT_ENV_FILE" "COPILOT_HUB_URL")"
fi

normalize_hub_url() {
  local raw="${1%/}"
  if [[ "$raw" =~ ^https://[^[:space:]]+$ ]] || [[ "$raw" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
    printf '%s' "$raw"
    return 0
  fi
  die "Invalid --hub URL '$1'. Must use https:// (or http://localhost for local dev)."
}

require_node_22() {
  command -v node >/dev/null 2>&1 || die "Node.js >= 22 is required ('node' not found on PATH). Install Node 22 LTS from https://nodejs.org/ and retry."
  local ver major
  ver="$(node -v 2>/dev/null || true)"
  major="${ver#v}"; major="${major%%.*}"
  if [[ ! "$major" =~ ^[0-9]+$ ]] || (( major < 22 )); then
    die "Node.js >= 22 is required (found '${ver:-unknown}'). Upgrade to Node 22 LTS and retry."
  fi
  NODE_BIN="$(command -v node)"
  NODE_VERSION="$ver"
}

run_status() {
  log "=== Web Agent Hub Host Status ==="
  if command -v node >/dev/null 2>&1; then log "Node.js: $(node -v) ($(command -v node))"; else log "Node.js: NOT INSTALLED (>= 22 required)"; fi
  for ef in "$COPILOT_ENV_FILE" "$DSH_ENV_FILE"; do
    [[ -f "$ef" ]] && log "Env file: $ef (present, secrets redacted)" || log "Env file: $ef (absent)"
  done
  local ptr="${RUNTIME_DIR}/current.json"
  if [[ -f "$ptr" ]] && command -v node >/dev/null 2>&1; then
    WAH_PTR="$ptr" node -e 'const p=JSON.parse(require("node:fs").readFileSync(process.env.WAH_PTR,"utf8"));console.log("[web-agent-hub] Runtime: v"+(p.version||"unknown")+" (sha256="+String(p.sha256||"").slice(0,12)+")");' || log "Runtime: unreadable pointer"
  else
    log "Runtime: not installed"
  fi
  if [[ "$OS_NAME" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then
    for svc in web-agent-hub-copilot.service web-agent-hub-dsh.service; do
      log "systemd ($svc): $(systemctl --user is-active "$svc" 2>/dev/null || printf inactive)"
    done
  elif [[ "$OS_NAME" == "Darwin" ]]; then
    launchctl list cc.cloga.web-agent-hub.copilot >/dev/null 2>&1 && log "launchd (cc.cloga.web-agent-hub.copilot): loaded" || log "launchd (cc.cloga.web-agent-hub.copilot): not loaded"
  fi
  if [[ -n "$HUB_URL" ]] && command -v node >/dev/null 2>&1; then
    WAH_HUB="$(normalize_hub_url "$HUB_URL")" node -e '
      fetch(process.env.WAH_HUB+"/api/health",{headers:{Accept:"application/json"}})
        .then(async r=>{const d=await r.json().catch(()=>null);console.log("[web-agent-hub] Hub /api/health: "+(r.ok&&d&&d.ok===true?"OK":"FAILED ("+r.status+")"));if(!(r.ok&&d&&d.ok===true))process.exitCode=1;})
        .catch(e=>{console.log("[web-agent-hub] Hub /api/health: UNREACHABLE ("+e.message+")");process.exitCode=1;});
    '
  else
    log "Hub /api/health: skipped (pass --hub <url> or configure worker.env)"
  fi
}

run_uninstall() {
  if (( DRY_RUN )); then
    log "[dry-run] Would stop & remove services (OS=${OS_NAME}) and remove ${RUNTIME_DIR}"
    (( PURGE )) && log "[dry-run] Would purge ${BASE_DIR}/*.env" || log "[dry-run] Would keep ${BASE_DIR}/*.env"
    return 0
  fi
  if [[ "$OS_NAME" == "Linux" ]]; then
    for svc in web-agent-hub-copilot.service web-agent-hub-dsh.service; do
      command -v systemctl >/dev/null 2>&1 && systemctl --user disable --now "$svc" >/dev/null 2>&1 || true
      rm -f "${HOME}/.config/systemd/user/${svc}"
    done
    command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 || true
  elif [[ "$OS_NAME" == "Darwin" ]]; then
    local plist="${HOME}/Library/LaunchAgents/cc.cloga.web-agent-hub.copilot.plist"
    if [[ -f "$plist" ]]; then
      launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || launchctl unload "$plist" >/dev/null 2>&1 || true
      rm -f "$plist"
    fi
  fi
  rm -rf "$RUNTIME_DIR" "${BASE_DIR}/run-copilot-worker.sh"
  log "Removed runtime directory and service files."
  if (( PURGE )); then
    rm -f "$COPILOT_ENV_FILE" "$DSH_ENV_FILE"
    log "Purged env files in ${BASE_DIR}."
  else
    log "Kept env files in ${BASE_DIR} (pass --purge to delete credentials)."
  fi
}

exchange_pairing_code() {
  local clean_hub="$1" env_file="$2" prefix="$3" include_runtime="$4"
  mkdir -p "$BASE_DIR"; chmod 700 "$BASE_DIR"
  WAH_HUB="$clean_hub" WAH_CODE="$PAIR_CODE" WAH_HOST_ID="$HOST_ID" WAH_DISPLAY_NAME="$DISPLAY_NAME" \
  WAH_ADAPTER="$ADAPTER" WAH_ENV_FILE="$env_file" WAH_ENV_PREFIX="$prefix" \
  WAH_RUNTIME_DIR="$RUNTIME_DIR" WAH_INCLUDE_RUNTIME="$include_runtime" "$NODE_BIN" -e '
    const fs = require("node:fs"), os = require("node:os");
    (async () => {
      const hub = process.env.WAH_HUB;
      const body = { pairingCode: process.env.WAH_CODE, adapterType: process.env.WAH_ADAPTER, displayName: process.env.WAH_DISPLAY_NAME || (os.hostname() + "-" + process.env.WAH_ADAPTER) };
      if (process.env.WAH_HOST_ID) body.agentId = process.env.WAH_HOST_ID;
      const res = await fetch(hub + "/api/hosts/pair", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok || !data.hostToken || !data.hostId) throw new Error("Pairing failed (" + res.status + "): " + (data.error || "Unknown error"));
      const clean = (v) => String(v || "").replace(/[\r\n]/g, "").trim();
      const p = process.env.WAH_ENV_PREFIX;
      const lines = ["# Generated by Web Agent Hub installer", p + "_URL=" + clean(hub), p + "_HOST_ID=" + clean(data.hostId), p + "_HOST_TOKEN=" + clean(data.hostToken), p + "_DISPLAY_NAME=" + clean(data.displayName || body.displayName)];
      if (process.env.WAH_INCLUDE_RUNTIME === "1") lines.push("COPILOT_WORKER_RUNTIME_DIR=" + clean(process.env.WAH_RUNTIME_DIR));
      fs.writeFileSync(process.env.WAH_ENV_FILE, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
      console.log("[web-agent-hub] Paired host " + clean(data.hostId) + " -> " + process.env.WAH_ENV_FILE);
    })().catch((e) => { console.error("[web-agent-hub] ERROR: " + e.message); process.exit(1); });
  '
  chmod 600 "$env_file"
}

install_copilot_cli() {
  local clean_hub="$1"
  [[ -n "$PAIR_CODE" || -f "$COPILOT_ENV_FILE" ]] || die "Missing --code <pairingCode> (no existing ${COPILOT_ENV_FILE} found)."
  if (( DRY_RUN )); then
    log "[dry-run] Adapter: copilot-cli (OS=${OS_NAME}) | Hub: ${clean_hub}"
    [[ -n "$PAIR_CODE" ]] && log "[dry-run] Would pair at ${clean_hub}/api/hosts/pair -> ${COPILOT_ENV_FILE} (0600)" || log "[dry-run] Would reuse ${COPILOT_ENV_FILE}"
    log "[dry-run] Would fetch manifest & bundle.bin, verify SHA-256, extract atomically to ${RUNTIME_DIR}/current/"
    log "[dry-run] Would install @github/copilot-sdk into ${RUNTIME_DIR}/sdk-deps/ and register user service"
    return 0
  fi

  require_node_22
  log "Using Node ${NODE_VERSION} (${NODE_BIN})"
  [[ -n "$PAIR_CODE" ]] && exchange_pairing_code "$clean_hub" "$COPILOT_ENV_FILE" "COPILOT_HUB" "1" || log "Reusing ${COPILOT_ENV_FILE}"

  log "Downloading and verifying copilot-worker release bundle..."
  WAH_HUB="$clean_hub" WAH_RUNTIME_DIR="$RUNTIME_DIR" "$NODE_BIN" -e '
    const crypto = require("node:crypto"), fs = require("node:fs"), path = require("node:path"), zlib = require("node:zlib");
    const isSafeRel = (r) => Boolean(r && typeof r === "string" && !r.startsWith("/") && !r.startsWith("\\") && !r.includes("\0") && !/^[a-zA-Z]:/.test(r) && r.split(/[\\/]+/).every((p) => p && p !== "." && p !== ".."));
    (async () => {
      const hub = process.env.WAH_HUB, runtimeDir = path.resolve(process.env.WAH_RUNTIME_DIR);
      const mRes = await fetch(hub + "/releases/copilot-worker/manifest.json", { headers: { Accept: "application/json" } });
      if (!mRes.ok) throw new Error("Failed to fetch manifest (" + mRes.status + ")");
      const manifest = await mRes.json();
      const expectedSha = String(manifest.bundleSha256 || manifest.sha256 || "").trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(expectedSha)) throw new Error("Manifest missing valid SHA-256");
      const rawUrl = String(manifest.bundleUrl || manifest.bundlePath || "/releases/copilot-worker/bundle.bin").trim();
      const bundleUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : new URL(rawUrl, hub + "/").toString();
      const bRes = await fetch(bundleUrl);
      if (!bRes.ok) throw new Error("Failed to download bundle (" + bRes.status + ")");
      const buf = Buffer.from(await bRes.arrayBuffer());
      const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
      if (actualSha !== expectedSha) throw new Error("Bundle SHA-256 mismatch: expected " + expectedSha + ", got " + actualSha);
      const payload = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
      if (!payload || typeof payload.files !== "object" || !payload.files) throw new Error("Invalid bundle payload");
      fs.mkdirSync(runtimeDir, { recursive: true });
      const staging = path.join(runtimeDir, ".staging-" + process.pid + "-" + Date.now());
      const current = path.join(runtimeDir, "current");
      const backup = path.join(runtimeDir, ".backup-" + process.pid + "-" + Date.now());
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
      const ptr = { activeReleaseDir: current, version: String(manifest.version || payload.version || ""), sha256: actualSha, entry: String(payload.entry || "adapters/copilot-worker/src/index.mjs"), supervisorEntry: String(payload.supervisorEntry || "adapters/copilot-worker/src/supervisor.mjs"), updatedAt: new Date().toISOString() };
      const tmp = path.join(runtimeDir, "current.json.tmp." + process.pid);
      fs.writeFileSync(tmp, JSON.stringify(ptr, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, path.join(runtimeDir, "current.json"));
      console.log("[web-agent-hub] Extracted runtime v" + ptr.version + " (sha256=" + actualSha.slice(0, 12) + ")");
    })().catch((e) => { console.error("[web-agent-hub] ERROR: " + e.message); process.exit(1); });
  '

  local sdk_dir="${RUNTIME_DIR}/sdk-deps"
  if [[ ! -f "${sdk_dir}/node_modules/@github/copilot-sdk/package.json" ]]; then
    log "Installing @github/copilot-sdk into ${sdk_dir}..."
    mkdir -p "$sdk_dir"
    [[ -f "${sdk_dir}/package.json" ]] || printf '{"name":"web-agent-hub-sdk-deps","private":true,"type":"module"}\n' > "${sdk_dir}/package.json"
    (cd "$sdk_dir" && npm install --no-audit --no-fund --omit=dev @github/copilot-sdk)
  fi

  if [[ "$OS_NAME" == "Linux" ]]; then
    mkdir -p "${HOME}/.config/systemd/user"
    cat > "${HOME}/.config/systemd/user/web-agent-hub-copilot.service" <<EOF
[Unit]
Description=Web Agent Hub Copilot Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.web-agent-hub/worker.env
ExecStart=${NODE_BIN} %h/.web-agent-hub/runtime/current/adapters/copilot-worker/src/supervisor.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload && systemctl --user enable web-agent-hub-copilot.service && systemctl --user restart web-agent-hub-copilot.service
      log "systemd user service enabled and restarted: web-agent-hub-copilot.service"
    fi
    if command -v loginctl >/dev/null 2>&1; then
      local linger; linger="$(loginctl show-user "${USER:-$(id -un)}" -p Linger --value 2>/dev/null || true)"
      [[ "$linger" == "yes" ]] || log "Tip: keep worker running after logout: sudo loginctl enable-linger \"${USER:-$(id -un)}\""
    fi
  elif [[ "$OS_NAME" == "Darwin" ]]; then
    local wrapper="${BASE_DIR}/run-copilot-worker.sh"
    local plist="${HOME}/Library/LaunchAgents/cc.cloga.web-agent-hub.copilot.plist"
    mkdir -p "${HOME}/Library/LaunchAgents" "${BASE_DIR}/logs"
    cat > "$wrapper" <<EOF
#!/usr/bin/env bash
set -euo pipefail
while IFS= read -r line || [[ -n "\$line" ]]; do
  line="\${line%\$'\\r'}"
  [[ -z "\$line" || "\$line" == \#* ]] && continue
  [[ "\$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || continue
  export "\${line%%=*}=\${line#*=}"
done < "${COPILOT_ENV_FILE}"
exec "${NODE_BIN}" "${RUNTIME_DIR}/current/adapters/copilot-worker/src/supervisor.mjs"
EOF
    chmod 700 "$wrapper"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>cc.cloga.web-agent-hub.copilot</string>
  <key>ProgramArguments</key><array><string>${wrapper}</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${BASE_DIR}/logs/copilot-worker.out.log</string>
  <key>StandardErrorPath</key><string>${BASE_DIR}/logs/copilot-worker.err.log</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || launchctl unload "$plist" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null || launchctl load "$plist"
    log "macOS LaunchAgent loaded: cc.cloga.web-agent-hub.copilot"
  fi

  log "Installation complete! Host worker is starting."
  if ! command -v copilot >/dev/null 2>&1 || ! copilot auth status >/dev/null 2>&1; then
    log "Next step: sign in to GitHub Copilot CLI via: copilot login --device-code"
  fi
}

install_dsh() {
  local clean_hub="$1"
  [[ -n "$PAIR_CODE" || -f "$DSH_ENV_FILE" ]] || die "Missing --code <pairingCode> (no existing ${DSH_ENV_FILE} found)."
  if (( DRY_RUN )); then
    log "[dry-run] Adapter: dsh (OS=${OS_NAME}) | Hub: ${clean_hub}"
    log "[dry-run] Would pair -> ${DSH_ENV_FILE} (0600), fetch DSH manifest/tarball, verify SHA-256, and install plugin"
    return 0
  fi
  require_node_22
  [[ -n "$PAIR_CODE" ]] && exchange_pairing_code "$clean_hub" "$DSH_ENV_FILE" "DSH_HUB" "0" || log "Reusing ${DSH_ENV_FILE}"
  local tgz_out="${BASE_DIR}/dsh-web-agent-hub.tgz"
  WAH_HUB="$clean_hub" WAH_TGZ_OUT="$tgz_out" "$NODE_BIN" -e '
    const crypto = require("node:crypto"), fs = require("node:fs");
    (async () => {
      const hub = process.env.WAH_HUB;
      const mRes = await fetch(hub + "/releases/dsh-plugin/manifest.json", { headers: { Accept: "application/json" } });
      if (!mRes.ok) throw new Error("Failed to fetch DSH manifest (" + mRes.status + ")");
      const m = await mRes.json();
      const raw = String(m.shellTarballUrl || m.shellTarballPath || m.shellTarball || m.shellLatestTarballPath || "").trim();
      if (!raw) throw new Error("DSH manifest missing shell tarball URL/path");
      const tRes = await fetch(/^https?:\/\//i.test(raw) ? raw : new URL(raw, hub + "/").toString());
      if (!tRes.ok) throw new Error("Failed to download DSH tarball (" + tRes.status + ")");
      const buf = Buffer.from(await tRes.arrayBuffer());
      const exp = String(m.shellTarballSha256 || "").trim().toLowerCase();
      if (exp && crypto.createHash("sha256").update(buf).digest("hex") !== exp) throw new Error("DSH tarball SHA-256 mismatch");
      fs.writeFileSync(process.env.WAH_TGZ_OUT, buf);
    })().catch((e) => { console.error("[web-agent-hub] ERROR: " + e.message); process.exit(1); });
  '
  if command -v dsh >/dev/null 2>&1; then
    local dsh_bin; dsh_bin="$(command -v dsh)"
    "$dsh_bin" plugin add "$tgz_out"
    if [[ "$OS_NAME" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then
      mkdir -p "${HOME}/.config/systemd/user"
      cat > "${HOME}/.config/systemd/user/web-agent-hub-dsh.service" <<EOF
[Unit]
Description=Web Agent Hub DSH Plugin Host
After=network-online.target
[Service]
Type=simple
EnvironmentFile=%h/.web-agent-hub/dsh-worker.env
ExecStart=${dsh_bin} start
Restart=always
RestartSec=3
[Install]
WantedBy=default.target
EOF
      systemctl --user daemon-reload && systemctl --user enable web-agent-hub-dsh.service && systemctl --user restart web-agent-hub-dsh.service
      log "systemd user service enabled and restarted: web-agent-hub-dsh.service"
    fi
  else
    log "DSH CLI not found on PATH. Install DSH, then run: dsh plugin add \"${tgz_out}\""
  fi
}

case "$MODE" in
  status)    run_status ;;
  uninstall) run_uninstall ;;
  install)
    [[ -n "$HUB_URL" ]] || die "Missing --hub <url> (or set WEB_AGENT_HUB_URL)."
    CLEAN_HUB="$(normalize_hub_url "$HUB_URL")"
    [[ "$ADAPTER" == "dsh" ]] && install_dsh "$CLEAN_HUB" || install_copilot_cli "$CLEAN_HUB"
    ;;
esac

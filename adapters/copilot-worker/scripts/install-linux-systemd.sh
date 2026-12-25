#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat <<'EOF'
Usage: install-linux-systemd.sh --hub-url https://hub.example [--with-dsh] [--start-now]
       install-linux-systemd.sh --dsh-only [--start-now]
Options: --node-bin PATH, --dsh-bin PATH, --dry-run (render units only)
Run as the service user. Set up ~/.web-agent-hub/copilot-worker.env and/or dsh.env
before starting the services. Linger and DSH plugin installation are not automated.
EOF
}

die() { printf '%s\n' "install-linux-systemd: $*" >&2; exit 1; }

hub_url= node_bin= dsh_bin=
worker=1 dsh=0 start_now=0 dry_run=0
while (($#)); do
  case "$1" in
    --hub-url|--node-bin|--dsh-bin)
      [[ ${2:-} && $2 != --* ]] || die "Missing value for $1."
      case "$1" in
        --hub-url) hub_url=$2 ;;
        --node-bin) node_bin=$2 ;;
        --dsh-bin) dsh_bin=$2 ;;
      esac
      shift ;;
    --with-dsh) dsh=1 ;;
    --dsh-only) worker=0; dsh=1 ;;
    --start-now) start_now=1 ;;
    --dry-run) dry_run=1 ;;
    -h|--help) usage; exit 0 ;;
    *) die 'Unknown option; see --help.' ;;
  esac
  shift
done

absolute_executable() {
  local executable=$1
  [[ $executable = /* && -f $executable && -x $executable && $executable != *[[:cntrl:]]* ]] ||
    die "Use an absolute executable path for $2."
  printf '%s' "$executable"
}

node_bin=$(absolute_executable "${node_bin:-$(type -P node || true)}" Node)
if ((dsh)); then
  dsh_bin=$(absolute_executable "${dsh_bin:-$(type -P dsh || true)}" DSH)
fi

unit_quote() {
  local value=${1//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//%/%%}
  printf '"%s"' "$value"
}

render_unit() {
  local service=$1 paths=${node_bin%/*}
  if [[ $service = copilot-worker ]]; then
    local copilot_bin
    copilot_bin=$(type -P copilot || true)
    if [[ $copilot_bin = /* && $copilot_bin != *[[:cntrl:]]* ]]; then paths+=:${copilot_bin%/*}; fi
  else
    paths+=:${dsh_bin%/*}
  fi
  cat <<EOF
[Unit]
Description=Web Agent Hub ($service)

[Service]
Type=exec
WorkingDirectory=%h
UMask=0077
Environment=$(unit_quote "PATH=$paths:/usr/local/bin:/usr/bin:/bin")
EnvironmentFile=%h/.web-agent-hub/$service.env
EOF
  if [[ $service = copilot-worker ]]; then
    cat <<EOF
Environment=COPILOT_WORKER_UPDATE_MODE=http
Environment=COPILOT_WORKER_RUNTIME_DIR=%h/.web-agent-hub/copilot-runtime
ExecStart=:$(unit_quote "$node_bin") "%h/.web-agent-hub/copilot-worker/adapters/copilot-worker/src/supervisor.mjs"
KillMode=mixed
EOF
  else
    printf 'ExecStart=:%s --profile web --no-open --host 127.0.0.1 --port 0\n' "$(unit_quote "$dsh_bin")"
  fi
  cat <<'EOF'
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=default.target
EOF
}

services=()
if ((worker)); then services+=(copilot-worker); fi
if ((dsh)); then services+=(dsh); fi
if ((dry_run)); then
  for service in "${services[@]}"; do
    printf '# web-agent-hub-%s.service\n' "$service"
    render_unit "$service"
  done
  exit 0
fi

[[ $OSTYPE = linux* && $EUID != 0 ]] || die 'Run on Linux as the service user, not with sudo.'
if ((worker)); then [[ -n $hub_url ]] || die 'Pass --hub-url for the Copilot Worker.'; fi

state_dir=$HOME/.web-agent-hub
default_unit_dir=$HOME/.config/systemd/user
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
[[ ! -L $state_dir ]] || die 'Refusing a symlink at ~/.web-agent-hub.'
if ((worker)); then
  for existing in "$state_dir/worker.env" "$default_unit_dir/web-agent-hub-copilot.service" "$unit_dir/web-agent-hub-copilot.service"; do
    [[ ! -e $existing && ! -L $existing ]] || die 'Copilot Worker is managed by the Hub pairing installer; do not install it twice.'
  done
fi
if ((dsh)); then
  [[ ! -e $state_dir/dsh-worker.env && ! -L $state_dir/dsh-worker.env ]] ||
    die 'DSH is managed by the Hub pairing installer; do not install it twice.'
fi
for service in "${services[@]}"; do
  unit=web-agent-hub-$service.service
  for existing in "$default_unit_dir/$unit" "$unit_dir/$unit"; do
    [[ -e $existing || -L $existing ]] || continue
    [[ ! -L $existing && -f $existing ]] && grep -Fxq "EnvironmentFile=%h/.web-agent-hub/$service.env" "$existing" ||
      die "Refusing to overwrite an existing $unit not managed by this installer."
  done
done

node_version=$("$node_bin" --version)
[[ $node_version =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die 'Use a supported stable Node executable.'
major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
((major >= 24)) || die 'Install the latest Node 24 LTS.'
if ((dsh && !((major == 24 && (minor > 22 || (minor == 22 && patch >= 3))) ||
  (major == 26 && (minor > 13 || (minor == 13 && patch >= 1))) || major > 26))); then
  die 'Install the latest Node 24 LTS (DSH requires ^24.22.3 or >=26.13.1).'
fi
if [[ $(loginctl show-user "${USER:-$(id -un)}" -p Linger) != Linger=yes ]]; then
  printf '%s\n' 'Linger is not enabled or could not be checked. Run sudo loginctl enable-linger "$USER" for boot/logout persistence.' >&2
fi
systemctl --user list-units --no-pager >/dev/null ||
  die 'Cannot reach the systemd user manager. Log in as the service user (e.g. over SSH), not via sudo.'

install -d -m 700 -- "$state_dir"
configured=1
for service in "${services[@]}"; do
  file=$state_dir/$service.env
  [[ ! -L $file && (! -e $file || -f $file) ]] || die "Unsafe $service.env; use a regular file."
  [[ -e $file ]] || touch -- "$file"
  if [[ ! -s $file ]]; then configured=0; fi
done
for file in "$state_dir"/*.env; do
  if [[ -f $file && ! -L $file ]]; then chmod 600 -- "$file"; fi
done
if ((start_now && !configured)); then die 'Configure the private env files before using --start-now.'; fi

if ((worker)); then
  "$node_bin" --input-type=module - "$hub_url" "$state_dir/copilot-worker" <<'NODE'
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const [, , hubUrl, dest] = process.argv;
const worker = 'adapters/copilot-worker/src/index.mjs';
const supervisor = 'adapters/copilot-worker/src/supervisor.mjs';
const MiB = 1024 * 1024;
const fail = (message) => { throw new Error(message); };

async function download(url, limit, label) {
  try {
    const response = await fetch(url, {
      redirect: 'error', headers: { 'Accept-Encoding': 'identity' }, signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok || !response.body) fail('HTTP request failed');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) fail('size limit exceeded');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } catch {
    fail(`Could not download ${label} (check the Hub URL, connectivity and release size).`);
  }
}

async function install() {
  const hub = URL.parse(hubUrl);
  if (!hub || (hub.protocol !== 'https:' && !(hub.protocol === 'http:' && hub.hostname === '127.0.0.1'))
    || hub.username || hub.password || hub.hash || hub.search || hub.pathname !== '/') {
    fail('Use an HTTPS Hub origin without credentials or a path.');
  }
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory() || !existsSync(join(dest, supervisor)) || !existsSync(join(dest, worker))) {
      fail('Existing Copilot bootstrap is invalid; inspect it before reinstalling.');
    }
    console.log('Keeping the existing Copilot bootstrap; its supervisor manages updates.');
    return;
  }
  const manifestUrl = new URL('/releases/copilot-worker/manifest.json', hub);
  const manifest = JSON.parse(await download(manifestUrl, 64 * 1024, 'manifest.json'));
  if (manifest?.format !== 'web-agent-hub-copilot-worker-manifest-v1'
    || manifest.entry !== worker || manifest.supervisorEntry !== supervisor
    || manifest.bundlePath !== '/releases/copilot-worker/bundle.bin'
    || typeof manifest.version !== 'string' || !/^[0-9A-Za-z.+-]{1,64}$/.test(manifest.version)
    || typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.sha256)
    || !Number.isSafeInteger(manifest.sizeBytes) || manifest.sizeBytes < 1 || manifest.sizeBytes > 16 * MiB) {
    fail('Invalid Copilot release manifest.');
  }
  const bytes = await download(new URL(manifest.bundlePath, hub), 16 * MiB, 'bundle.bin');
  if (bytes.length !== manifest.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) {
    fail('Copilot bundle size or SHA-256 mismatch; nothing was installed.');
  }
  const bundle = JSON.parse(gunzipSync(bytes, { maxOutputLength: 64 * MiB }));
  if (bundle?.format !== 'web-agent-hub-copilot-worker-bundle-v1' || bundle.version !== manifest.version
    || bundle.entry !== worker || bundle.supervisorEntry !== supervisor
    || typeof bundle.files?.[worker] !== 'string' || typeof bundle.files?.[supervisor] !== 'string') {
    fail('Invalid Copilot release bundle.');
  }
  const entries = Object.entries(bundle.files);
  const safePath = /^[0-9A-Za-z_-][0-9A-Za-z._-]*(?:\/[0-9A-Za-z_-][0-9A-Za-z._-]*)*$/;
  if (entries.some(([file, content]) => !safePath.test(file) || typeof content !== 'string')) {
    fail('Unsafe file in Copilot release bundle.');
  }
  const stage = mkdtempSync(join(dirname(dest), '.copilot-bootstrap-'));
  try {
    for (const [file, content] of entries) {
      const target = join(stage, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { flag: 'wx' });
    }
    renameSync(stage, dest);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log(`Installed Copilot Worker ${manifest.version} (SHA-256 ${manifest.sha256.slice(0, 12)}).`);
}

try {
  await install();
} catch (error) {
  const message = error instanceof SyntaxError ? 'Malformed release JSON.'
    : error.code ? 'Could not unpack or publish the Copilot bootstrap; check disk and permissions.'
    : error.message;
  console.error(`install-linux-systemd: ${message}`);
  process.exitCode = 1;
}
NODE
fi

mkdir -p -- "$unit_dir"
tmp_unit=
trap 'if [[ -n $tmp_unit ]]; then rm -f -- "$tmp_unit"; fi' EXIT
units=()
for service in "${services[@]}"; do
  unit=web-agent-hub-$service.service
  units+=("$unit")
  tmp_unit=$(mktemp -- "$unit_dir/.$unit.XXXXXX")
  render_unit "$service" > "$tmp_unit"
  mv -fT -- "$tmp_unit" "$unit_dir/$unit"
  tmp_unit=
done
systemctl --user daemon-reload
if ((start_now)); then
  systemctl --user enable --now "${units[@]}"
elif ((configured)); then
  systemctl --user enable "${units[@]}"
else
  printf '%s\n' 'Complete the private env files and rerun to enable boot startup.'
fi
printf 'Registered systemd user units: %s\n' "${units[*]}"

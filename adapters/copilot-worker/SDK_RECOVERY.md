# SDK discovery and recovery (2026-12-12)

## Benchmark / gap analysis

- [Node ESM](https://nodejs.org/api/esm.html#no-node_path) does not use
  `NODE_PATH`. Release workers now try bundled SDKs (see below), native import, then explicit file URLs
  from NODE_PATH roots, runtime/sdk-deps, cwd/node_modules, the cwd adapter's
  node_modules, APPDATA/npm/node_modules, Node's global module directories,
  and an explicitly configured npm prefix, in that order.
- [Conditional exports](https://nodejs.org/api/packages.html#conditional-exports)
  select ordered Node/import/default conditions. Package root exports are
  preferred; `module` and `main` are fallbacks only when exports are absent.
  Existing broken packages are diagnosed, not silently reinstalled.
- [npm install](https://docs.npmjs.com/cli/v11/commands/npm-install/) supports
  `--no-audit --no-fund --omit=dev` and package ranges. Windows cannot exec
  npm.cmd without a shell; the loader locates npm-cli.js beside Node or PATH
  installations and invokes it through Node with fixed argument arrays.
  [npm configuration precedence](https://docs.npmjs.com/cli/v11/using-npm/config/)
  requires explicit local mode/prefix overrides; cwd alone is not isolation.

## Executable guardrails

`test/sdkLoader.test.mjs` verifies real ESM files/URLs, discovery precedence,
conditional exports, shell-free npm execution, exact argument shape, package
initialization, concurrent callers/processes, timeout, persistent failure
cooldown, credential/ANSI-safe diagnostics, and bundled import closure.

## Bundled SDK discovery (zero network)

The loader accepts an optional `copilotBin`; startup warmup, turns and MCP
discovery pass their resolved runtime path. An absolute
`copilot/pkg/<arch>/<version>/prebuilds/<arch>/copilot-runtime[.exe]`
first selects that package's `copilot-sdk/index.js`, even if a newer package
or an npm SDK exists. `COPILOT_CLI_BIN` is also honored when no argument is
provided. On Windows, discovery then scans
`%LOCALAPPDATA%/copilot/pkg/win32-x64/<version>/copilot-sdk/index.js`
in descending version order, using the exact same comparator as the runtime
resolver (stable before prerelease, numeric prerelease components).
Finally it checks
`%LOCALAPPDATA%/Programs/GitHub Copilot/copilot-sdk/index.js`.
Absent LOCALAPPDATA uses the same home/AppData/Local fallback as the runner.
Other platforms only check a matching explicitly supplied runtime path.

Every imported module must export a callable `CopilotClient`. Bundled
discovery/import failures warn and continue to the next candidate, including
an SDK whose ESM `.js` file cannot load under its surrounding package scope.
[Node package syntax detection](https://nodejs.org/api/packages.html#syntax-detection)
can recognize a scope-less ESM `.js` on recent Node versions; older versions
may reject it. The loader uses normal file-URL imports and never writes a
package manifest or copies/rewrites files in a Copilot installation.
The versioned package with its declared module scope is preferred to the App
directory. A usable local SDK bypasses npm, install locks and failure cooldown.

SDK-engine workers start a single non-blocking background load during startup
(except under `NODE_ENV=test`, or when already loaded). The same loader is used by turns and MCP
discovery. Successful loading of a `CopilotClient` export sets heartbeat
`controlPlane.sdkAvailable` and `readonlyCapable` to true; pending or failed
warmup leaves them false. Startup and heartbeats never await installation.
The adapter enriches its own heartbeat at the injected fetch boundary because
the shared bridge's telemetry allowlist predates SDK capability fields; other
requests and the DSH bridge are unchanged.
Only when no usable bundled SDK exists and all user-managed
candidate package directories are absent does npm install
`@github/copilot-sdk@1.0.34` into `<runtimeDir>/sdk-deps`; it never installs into
the release tree or a live CLI profile. An incomplete managed SDK cache can be
repaired; broken user-managed candidates still produce explicit errors.

Automatic role preflight uses only the exact npm SDK (a separate
`<runtimeDir>/sdk-deps-role-1.0.34` cache when needed), starts its bundled runtime
without CLI path overrides, and verifies runtime `1.0.112` before opening the
session. Manual SDK discovery remains unchanged.
No credentials are provisioned.
Installation can run package lifecycle scripts under the existing host account.
Local-mode/prefix/workspace overrides prevent inherited npm location settings
from redirecting installation. The first attempt respects the host's default
npm configuration: no userconfig or registry override, preserving user/global
`.npmrc`, corporate mirrors, proxies and enterprise CA configuration.
It receives at most `min(90000, floor(timeoutMs * 0.55), timeoutMs - 6000)` milliseconds (minimum 1ms, capped at `timeoutMs`) so a timed-out first attempt still leaves budget for process termination and public-registry fallback.
Any failure, including a child timeout or TLS failure, permits exactly one
public-registry fallback if the caller has not aborted and time remains.
The fallback uses an empty `sdk-install.npmrc` user configuration and explicitly
selects `https://registry.npmjs.org`, clearing inherited registry/userconfig/globalconfig
environment overrides. Proxy and TLS/CA settings remain intact; TLS verification
is never disabled. The fallback receives only the remaining total deadline.
User cancellation or exhausted total budget never retries.
If both attempts fail, separately labeled, bounded, sanitized diagnostics from
both the host configuration and public fallback are retained, including when
the public fallback is aborted by the loader's total deadline.
Actionable npm stderr lines (or the nonempty stderr tail) precede
command-path noise, with URL credentials, npm authentication fields and
Bearer/Basic tokens redacted before truncation and logging. Terminal control
sequences are stripped before matching credentials.

A process-wide single-flight and an OS-owned loopback listener serialize
recovery across overlapping workers. The listener accepts no application data,
binds only 127.0.0.1, and is automatically released on process death; there are
no stale-lock files to reclaim. Its runtime-path hash selects a high port;
an unrelated port collision safely delays installation instead of stealing it.
[Node net](https://nodejs.org/api/net.html#serverlistenoptions-callback) defines
the exclusive listen/close lifecycle. The 180-second deadline includes lock
waiting and aborts npm on timeout. A persisted timestamp enforces a ten-minute
failure cooldown across restarts of the same version. Failure records contain
`{ failedAt, workerVersion }`; a different worker version (or a legacy record
without a version) bypasses the old cooldown immediately. Windows uses an
OS-owned named pipe instead of a TCP port.

Failures are logged and carry `isSdkUnavailable = true`; the runner retains its
existing fallback behavior. This cannot repair missing npm, policy denials
on both registries, credentials, or CLI authentication remotely. DSH uses its
own runner and does not install the Copilot SDK; no DSH runtime change is needed.
The HTTP release is built and published by `Deploy Azure Static Web App`;
there is no separate Copilot-worker release workflow. The supervisor downloads
that manifest and drains old turns while starting the upgraded worker.

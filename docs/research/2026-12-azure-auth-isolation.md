# Azure CLI remote authentication contract

verified_at: 2026-12-12
recheck_trigger: Azure CLI login output/flags, Windows launcher, broker behavior, or Copilot session environment APIs change
related_assets: adapters/shared/azureAuth.mjs; api/src/lib/azureAuth.js; adapters/copilot-worker/test/azure-auth.test.mjs; api/test/azure-auth.test.js

## Verified references

- [Microsoft interactive authentication](https://learn.microsoft.com/en-us/cli/azure/authenticate-azure-cli-interactively): Device Code is supported; broker and subscription-selector behavior must not be changed globally.
- [Microsoft CLI configuration](https://learn.microsoft.com/en-us/cli/azure/azure-cli-configuration): `AZURE_CONFIG_DIR` defaults to native `.azure`; environment configuration is `AZURE_{section}_{name}` and overrides files.
- [Node child processes](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows): `.cmd` is not directly executable through `execFile`; Windows launch and cancellation require explicit handling.
- Installed `az login/account list/account set/logout --help` independently confirmed the exact command arguments.
- [Copilot SDK 1.0.34 declarations](https://registry.npmjs.org/@github/copilot-sdk/-/copilot-sdk-1.0.34.tgz): `CopilotClientOptions.connection` supports `kind: "stdio"` and child-only `env`; used for Azure-bound turns.

## Gap analysis and adopted executable guardrails

Existing MCP authentication does not physically isolate Azure CLI caches or protect native Windows broker state. GitHub account health is not proof of Azure authorization.

1. Strict named profile IDs and physical-path containment; test traversal and symlink/junction escape.
2. Child-only Azure configuration; never change process-wide environment or native default subscription.
3. Remote mutations reject native `default` on both API and host; only named profiles may log in/out or switch subscriptions.
4. Cloud ingress and persisted heartbeat use bounded metadata allowlists, not CLI output, credentials, or raw errors.
5. Task context is derived from Owner repository bindings and revalidated using authenticated host credentials.
6. Heartbeats never await probes; concurrent probes coalesce and cache for 120 seconds.
7. Release manifests and both adapters inherit shared management; full six-stage CI verifies packaging, versions, UI CSP and asset-cache parity.

## Phase 2 delta (2026-12-12)

Rechecked Microsoft interactive-login and account references; use child-only broker/
selector overrides and `az login --use-device-code --allow-no-subscriptions --output none`.
[Azure Tables transactions](https://learn.microsoft.com/en-us/javascript/api/@azure/data-tables/tableclient)
and [conditional update actions](https://learn.microsoft.com/en-us/javascript/api/@azure/data-tables/updateentityaction)
replace the legacy process-local request Map: atomically acquire a profile slot and
claim authenticated host commands with ETags. Tests cover replay, concurrent claims,
host/Owner isolation, bounded code parsing and terminal code removal. No credential
output or operation status is broadcast into browser-accessible host groups.

## Rejected / deferred

- Global `az account set` and `az config set`: affect existing corporate sessions.
- Cloud token exchange/storage and automatic OAuth completion: violate host-only credentials and human MFA boundaries.
- Global SDK environment mutation: concurrent sessions could run against another profile.
- Native-default mutations remain rejected; a consent checkbox is not physical isolation.
- Process-local operation Maps are rejected for scale-out; existing durable Store is reused.

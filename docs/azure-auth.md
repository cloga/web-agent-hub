# Azure profiles: remote Owner management

Azure credentials remain on each host. Heartbeats carry only bounded account metadata;
only Owners can read it through hosts, the global agent directory, or
`GET /api/azure/config`. Responses from Azure configuration routes are `no-store`.

For each accessible host, `get_global_directory` keeps `controlPlane.toolchains.az`
even when detailed Azure metadata is dropped to fit the response budget. It reports
`auth:<count>` for authenticated profiles, `installed` when the CLI is available
without an authenticated profile, and `null` when unavailable or not reported.
This heartbeat signal contains no profile IDs, account names, tenant or subscription
IDs, or tokens. Read-only `ask_agents` cannot run Shell commands; that restriction
does not mean the CLI is missing. Use `dispatch_task` on a capable host to verify
anything that requires command execution.

Owners can replace repository bindings with `PUT /api/azure/bindings`:

```json
{"bindings":{"owner/*":{"profileId":"team"},"owner/repo":{"profileId":"deploy","subscriptionId":"11111111-2222-3333-4444-555555555555"}}}
```

Repository names are normalized to lowercase. Exact `owner/repo` bindings take
precedence over `owner/*`. Optional subscription and tenant IDs
must be UUIDs. Named profiles match `^[a-z0-9][a-z0-9_-]{0,31}$` and resolve to
`~/.web-agent-hub/azure-profiles/<profileId>`. `default` resolves to `~/.azure`,
ignoring inherited `AZURE_CONFIG_DIR`. Symlink/junction profile paths are rejected.
Owners manage profiles from Settings → Agent nodes → Azure CLI. Device Code login
creates a named profile without touching native `~/.azure`; `default` is read-only
for remote management. Login, subscription changes and logout of `default` are
rejected by both the API and host.

Use **会话档位** on the host's Azure settings card to choose a profile for an editable
direct session. Owners can also pass `azureProfileId` and optional `azureSubscriptionId`
to `POST /api/sessions`, `PATCH /api/sessions/{sessionId}`, or a new work-order
dispatch (`POST /api/sessions/{sessionId}/work-orders` / `dispatch_task`).
Use `azureProfileId: null` to restore repository routing. An explicit work-order
selection overrides the source session selection; either selection replaces the
entire repository binding, so a previous account's tenant or subscription does not
carry over. Already dispatched turns are unchanged, and execution sessions retain
the selection on work-order retry. These settings are independent of GitHub and
Copilot profile selection.

## Remote operations

All member routes require an Owner session and return `Cache-Control: no-store`:

| Route | Request / result |
| --- | --- |
| `POST /api/azure/hosts/{hostId}/login/start` | `{profileId, tenantId?}` → `{operationId, expiresAt}` |
| `GET /api/azure/operations/{operationId}` | `pending` → `code_ready` → `succeeded`, `failed`, `cancelled` or `timed_out` |
| `POST /api/azure/operations/{operationId}/cancel` | Request cancellation; polling confirms host termination |
| `POST /api/azure/hosts/{hostId}/action` | `{profileId, action: "refresh" \| "set-subscription" \| "logout", subscriptionId?}` |

Only online, enabled, Owner-accessible hosts accept new operations. Refresh forces a
fresh probe and immediate heartbeat. The login dialog offers existing/new named
profiles, optional tenant UUID, a Microsoft-only link, device-code copy, polling and
cancellation. Offline hosts remain visible but their actions are disabled. Binding
rows support editing, removal and optional subscription/tenant selection.

Operation state uses the existing MemoryStore/Azure sessions table (no new service).
Atomic profile-slot acquisition and ETag command claims prevent concurrent operations
and replays across API instances. Each profile retains its latest state; starting a
new operation invalidates the previous operation ID. Index rows contain no credentials.
Operations expire after 10 minutes; the host stops login after at most 8 minutes
(and before the command deadline). Codes are omitted from terminal/expired responses.
The host confirms process-tree termination on cancellation, including every refresh
child, and retains a busy guard/quarantines affected profile directories if termination
cannot be confirmed. An early authorized cancellation is retained until start initialization.
Forced refresh probes are serialized across profiles so cancelling one operation never
terminates another operation's probe; cancelled waiters launch no children.

WebPubSub messages are notifications, not authorization: both adapters claim the
stored command through authenticated `GET /api/hosts/azure/command`. Progress is sent
only to authenticated `POST /api/hosts/azure/auth-status`, checked against operation,
host, profile and initiating Owner. No raw CLI output or token material is persisted
or returned. Polling, not a public status broadcast, is authoritative. OAuth/MFA must
be completed by the human in Microsoft's page; conditional-access denial is not bypassed.
After a successful login, subscription switch or logout, the Hub notifies online,
Owner-accessible hosts in the same `machineGroupId`. Each sibling validates the
notification, probes its own profile directory, and publishes a fresh heartbeat
without another login. The settings view reconciles those heartbeats; a missed
notification falls back to the regular cached probe.

The shared bridge serves both adapters, reads a TTL-cached snapshot without blocking
heartbeats, and probes only `az account list --output json` with a short timeout.
Errors are fixed codes, never raw CLI output. Summaries contain at most 16 profiles
and 10 subscriptions per profile. No tokens or credential files are uploaded.

Owner repository mappings attach `azureContext` to session/work-order dispatch.
Work-order retries and continuations (including automatic reassignment and queued
continuations) retain the original Owner's frozen profile, subscription and tenant,
or its unbound state, instead of resolving newer settings. A continuation can still
specify a new selection through the existing Owner-only override.
Hosts revalidate bound turn context against the authenticated durable turn before
execution. Copilot ACP, CLI and SDK children and DSH Desktop's local `bash`/`pwsh`
tool children receive `AZURE_CONFIG_DIR`, broker disabled, and the v2 login selector
disabled. The environment also carries the selected `AZURE_SUBSCRIPTION_ID` for
tools that read it; Azure CLI itself still needs `--subscription` where supported.
Neither the parent environment nor the default subscription is modified. DSH
isolates the environment at `ShellExecutor.resolve`, after associating a tool call
with the admitted Hub prompt. Persistent terminals, delegated remote shells, and
older DSH compositions without `ctx.shell.resolve` are not covered by that seam.
Use local shell tools; older compositions receive explicit per-command scoping
instructions. When scoping a command manually, also set
`AZURE_CORE_ENABLE_BROKER_ON_WINDOWS=false` and `AZURE_CORE_LOGIN_EXPERIENCE_V2=off`
in that child only. Neither approach is a security sandbox. Both adapters instruct
the agent never to use `az account set` or print credential material.

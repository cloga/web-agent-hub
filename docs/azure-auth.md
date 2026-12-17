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
{"bindings":{"owner/repo":{"profileId":"team","subscriptionId":"11111111-2222-3333-4444-555555555555","label":"Team"}}}
```

Projects and Azure bindings accept GitHub `owner/repo` and Azure DevOps Git
addresses (modern/legacy HTTPS and v3 SSH). For example,
`https://example-org.visualstudio.com/DefaultCollection/Release%20Core/_git/Review%20Portal`
matches the same workspace and binding as
`dev.azure.com/example-org/release%20core/review%20portal`. Keys are lowercased
and spaces are encoded as `%20`. Optional subscription and tenant IDs
must be UUIDs. Named profiles match `^[a-z0-9][a-z0-9_-]{0,31}$` and resolve to
`~/.web-agent-hub/azure-profiles/<profileId>`. `default` resolves to `~/.azure`,
ignoring inherited `AZURE_CONFIG_DIR`. Symlink/junction profile paths are rejected.
Owners manage profiles from Settings → Agent nodes → Azure CLI. Device Code login
creates a named profile without touching native `~/.azure`; `default` is read-only
for remote management. Login, subscription changes and logout of `default` are
rejected by both the API and host. Existing Phase 1 task-routing behavior is unchanged.

For Azure DevOps, host workspace readiness checks the effective HTTPS or SSH push
remote with a non-interactive Git dry run. This checks access to the push endpoint
without updating refs or proving branch-specific permissions or policies.
The network probe defaults to 8 seconds independently of the 2-second local Git
timeout. Hosts can set `HUB_ADO_PROBE_TIMEOUT_MS` (clamped to 1–15 seconds); the
inspection cache TTL is unchanged.

Azure CLI profile bindings do not supply Git credentials: configure a non-interactive
Git credential helper for HTTPS or a trusted host key and usable SSH key for SSH.
ADO workspaces report Git push readiness independently. Automated PR creation
and deterministic merge commands remain GitHub-only.

## Azure DevOps PR review

For a Super Master or Project Lead implementation bound to an ADO repository, submit a structured
`pr_ready` receipt with its browser PR URL (`dev.azure.com` or `*.visualstudio.com`,
including legacy `DefaultCollection` URLs),
PR number, 40-character source SHA, risk tier and check evidence. The Hub rejects
cross-repository or conflicting receipts; prose is not proof.
Both adapters expose `submit_pr_ready` on an eligible turn with a canonical ADO
binding. Pass the PR number, source SHA, risk tier and successful check names;
the browser URL is synthesized from the binding unless a same-repo URL is
provided. The tool stages evidence only. For ADO it also accepts the existing
`live_e2e` declaration with a non-exempt track.

The Hub routes an isolated read-only Critic to an updated DSH or Copilot host
advertising a connected, authenticated `ado` or `azure-devops` MCP. That MCP must
be able to read the full PR diff (iteration changes and exact commit file contents),
policy evaluations and Pipeline builds. The Critic checks the exact source SHA
(or its current server-generated PR validation merge commit), all required checks,
and each acceptance criterion. Check names match case-insensitively; missing or
ambiguous matches fail verification. Missing tools, incomplete diffs and inconclusive
policies/checks cannot pass. An installed `az` CLI alone is not a verifier capability:
these turns do not open a shell or invoke unrestricted CLI commands.
Copilot also denies ADO MCP calls outside the read allowlist before execution,
including on ADO-scoped asks. An ADO re-review includes the prior blockers and
reviews the full diff again because the Hub has not independently pinned an ADO
base and ancestry range for a focused repair review.

ADO pre-merge passes require an Owner Decision Inbox approval bound to the reviewed
SHA by default. `WAH_ADO_PR_NO_APPROVAL_REPOS` may list exact comma-separated canonical
ADO repo keys to waive that provider default; an explicit L3 or another human
boundary still requires approval. Approval closes the Decision Inbox item and
routes verified follow-ups; it does not satisfy a merge-dependent follow-up or complete the PR.
An authorized human completes it in ADO after confirming the approved head and
current branch policies; the Hub neither bypasses policy nor reports a merge receipt.

An owner-bound Project Lead can use `get_project_directory` to find online
registered workspaces for its primary and additional repos, then dispatch to a
pinned host or from a candidate list. Writable Azure DevOps implementation and
refactor orders follow the same ADO PR review contract above, not GitHub PR or merge automation.
Use `verified` or `terminal` dependencies and follow-ups for ADO. Project
follow-up notifications are persisted in the coordinator chat without starting
a global orchestration turn. The directory uses the same Git readiness as
dispatch, including the owner's named GitHub profile bindings. Only the Project
owner can review or approve its orders in Decision Inbox; unified L3 approval
still requires the exact reviewed head. When scoped recovery cannot proceed,
the coordinator chat receives a durable handback.

### Phase 1 host lifecycle primitives

The shared adapter can create or reuse an active same-branch PR, edit title or
description, and read PR state, blocking policy evaluations, current-commit builds
and review threads. For agent or human review comments, it posts the full fix
commit SHA before marking the thread `fixed`. A failed resolution can leave the
reply posted: inspect the thread before retrying. Reopened and pending threads
count as unresolved; deleted/system-only threads do not. New read-only review
receipts may opt in with `threadsReviewed: true` and `unresolvedThreadCount: 0`;
older receipts that omit both fields remain valid.

These primitives use the existing Azure CLI session in the selected `AZURE_CONFIG_DIR`.
The short-lived bearer is sent only to Azure DevOps, never to the Hub. Heartbeats
advertise a numeric implementation version, not authentication or write permission.
The Auto-Complete primitive rechecks the reviewed SHA and sets `bypassPolicy: false`,
but Azure DevOps does not document an atomic or persistent SHA pin for Auto-Complete.
The Hub does not call it in Phase 1. See the [verified contracts](research/2026-12-18-ado-pr-lifecycle-contracts.md).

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

The shared bridge serves both adapters, reads a TTL-cached snapshot without blocking
heartbeats, and probes only `az account list --output json` with a short timeout.
Errors are fixed codes, never raw CLI output. Summaries contain at most 16 profiles
and 10 subscriptions per profile. No tokens or credential files are uploaded.

Owner repository mappings attach `azureContext` to session/work-order dispatch.
Hosts revalidate bound turn context against the authenticated durable turn before
execution. Copilot ACP, CLI and SDK children receive an isolated `AZURE_CONFIG_DIR`;
the parent environment and default subscription are not modified.
DSH Cordis has no verified per-turn child-environment seam: it receives explicit
per-command profile/subscription instructions instead. This fallback is guidance,
not a security sandbox. Both adapters instruct the agent never to use `az account set`
or print credential material.

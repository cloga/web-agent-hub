# Adapter discovery and diagnostics (2026-12-11)

## Benchmark and gap analysis

- [Node process execution](https://nodejs.org/api/child_process.html#child_processexecfilefile-args-options-callback):
  shell-free `execFile` still needs an executable available to the child.
  Shared Git discovery now prefers `WEB_AGENT_HUB_GIT_BIN`, PATH, then Windows
  Copilot caches (newest numeric version first) and standard Git installations.
  Successful resolutions are cached per environment and revalidated.
- [Git SSH configuration](https://git-scm.com/docs/git-config#Documentation/git-config.txt-coresshCommand):
  SSH identity is independent of HTTPS credentials. SSH remotes do not consult
  `gh auth`; HTTPS owner mismatch and proxy protections remain unchanged.
  Inspection is metadata-only, not a network proof of push authorization.
- [Copilot SDK skills](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/skills)
  documents session `skillDirectories`; discovery settings depend on SDK version.
  Explicit directory lists remain overrides. Otherwise config skills,
  `~/.copilot/skills`, and `~/.agents/skills` are merged by canonical path.
  `disableSkills`, `isSuperMasterAsk`, and `no_tools` omit adapter-injected
  directories and budget scanning; this does not promise to disable SDK-native
  discovery.

## Executable guardrails

`adapter-foundations.test.mjs` and `mcp.test.mjs` cover discovery precedence,
missing Git, both Git execution seams, SSH/HTTPS identity separation, skill
directory aliases, recursive metadata scanning, exact budget thresholds,
lightweight sessions, ANSI-before-truncation, and release dependencies.
Both adapter suites and the DSH build/contract check exercise the shared code.

`scanSkillBudget` reads frontmatter only for indexing, never executes skills,
follows directory links with cycle detection, and reports scan errors explicitly.
It returns `totalSkills`, `uniqueSkills`, duplicate names/counts/paths,
`descriptionChars`, `deduplicatedDescriptionChars` (first name wins),
`budgetChars`, `exceeded`, and `errors`. Character counts use JavaScript string
length. The default 15,000-character warning conservatively uses the **raw**
description total, including duplicate names. It never truncates descriptions
or blocks sessions. Common scalar, quoted, literal, and folded frontmatter
fields are supported; this is not a general-purpose YAML parser.

## DSH Copilot tool schemas (2026-12-16)

Copilot Responses rejected `uniqueItems` in a strict tool declaration. The Hub's
`submit_pr_ready` now relies on its existing distinct-check-name validation.
DSH also forwards built-in tools, MCP `inputSchema`, and declarations replayed
from session history. The DSH `0.3.0-rc.2` adapter dispatch hook (`forAdapter`)
sanitizes copies of those declarations after history projection for
`github-copilot` only. It leaves registered schemas, execution validation,
other providers, and the Copilot CLI path unchanged. If a DSH upgrade removes
the hook, the runner logs that schema compatibility is unavailable.
`copilot-tool-schema.test.mjs` covers nested schemas and overlapping runtimes.

## Host toolchain readiness

Both adapters report `controlPlane.toolchains` through the shared bridge.
Read-only probes run in a background worker, never on the heartbeat event loop,
with an 800 ms maximum for most local version commands, 2,500 ms for `gh --version`
and the Node pipe check, and a 3,000 ms per-command GitHub authentication budget
(configurable up to 8,000 ms). After ten minutes, a normal refresh can retain the
last healthy result for up to another 30 seconds if authentication is unchanged.
An auth change or a failed refresh invalidates that result immediately. Failed
pipe or GitHub checks are retried after 30 seconds; failed snapshots expire
after at most 60 seconds even if a retry has not succeeded. The first heartbeat
may omit readiness until the worker finishes. Missing or older-host telemetry is
unknown, not proof that tools are available.

`controlPlane.probes` reports when the worker last checked child-process pipes,
an executable Chromium or Chromium headless shell matching the local Playwright
package, and GitHub API connectivity. The worker does not launch a browser or
push anything. GitHub is checked with a read-only, five-second `/rate_limit`
request per active account, scoped to that account's CLI profile. Rate limiting
means the API is reachable, not that the credentials are broken. An API success
does not guarantee write access to a particular repository.
After a profile login, logout, account change, or explicit refresh, a new
background probe replaces the cached API result. GitHub readiness remains blocked
while that probe is pending, and its result triggers a fresh heartbeat.
CLI startup timeouts and permission errors are distinct from a missing
executable. If a newer auth snapshot proves the CLI is present, even when
signed out, stale `gh_unavailable` becomes `github_probe_pending` until rechecked.

Only major/minor versions and GitHub login state are published: `node`, `git`,
`python`, `gh`, and optional `az`. Missing tools are `null`; installed GitHub CLI
without a verified github.com login in the default or isolated profiles is
`"unauth"`; otherwise `"auth:<login>"` prefers the default active login.
`controlPlane.ghPrOwners` lists up to eight authenticated logins across profiles.
The display cap does not stop the bounded scan of isolated profiles.
PR readiness requires a github.com remote and a matching owner in the profile
the workspace will use;
it does not prove GitHub authorization for any particular repository.
Python tries `python`, `python3`, then `py -3`, accepting only
successful stdout matching the Python version banner (not Windows Store stubs).
No paths, raw process output, tokens or environment values are reported.
The object is strictly under 120 UTF-8 bytes; optional Azure CLI information is
omitted at that limit. API ingestion and directory reads apply the same field
allowlist. Under the 25,000-byte directory limit, toolchain summaries are dropped
before work or reference history, with `toolchainsTruncated=true` when the marker
itself fits. Missing summaries must always be treated as unknown readiness.

An authenticated matching managed profile clears the legacy global `gh` login
warning for a direct HTTPS GitHub workspace. A failed pipe or GitHub probe, or an
unauthenticated bound profile, leaves it ineligible. Unbound workspaces use the
default profile's probe; another profile's success does not override its failure.
SSH push authentication is independent of `gh`.

The bridge initializes the default member workspace on first use. An explicit
project workspace must already exist; the bridge never creates it or silently
falls back to the default. Before a write turn starts its runner, the bridge
checks workspace readability, child-process pipes, and `git --version` within a
five-second total budget. For a bound GitHub delivery it also checks the profile
directory and `gh --version` locally, without checking the network or creating
profile files. Failures are reported
as `[INFRA_PREFLIGHT_FAILED]` with a reason code and no runner call. Read-only,
research, review, no-tools and Super Master Ask turns are exempt.
The DSH build copies all shared modules into `lib/`, including the worker entry;
the Copilot release explicitly includes it. Both adapters require the coordinated
version update; no shell minimum is raised and no live host is modified here.

The activity-aware turn lease rollout requires Copilot worker 0.2.52 and DSH
plugin 0.2.42. Both release manifests derive their versions from package.json;
the Copilot release includes `turnLease.mjs` for SDK, ACP, and CLI execution.

## Runaway turns: deterministic detection and progressive wrap-up

While silent in-flight tools are reaped by `turnLease.mjs` (default 20 minutes),
actively spinning loops continuously refresh `lastActivityAt` without tripping
idle stall checks. Both adapters share `adapters/shared/runawayGuard.mjs` inside
`WebAgentHubBridge`. No additional model calls or up-front prompt are needed.

- **Doom loops**: Compare normalized tool names, argument hashes and outcome
  hashes in a 20-call window per root turn or child ID. Nudge after three
  consecutive matching errors/observations or three full cycles of 2–4 calls.
  Request wrap-up at five matching errors, four identical observations, or four
  full cycles, and only after another matching call starts after the nudge.
  Different known inputs or error messages break a streak. When input is
  unavailable, only a matching concrete failure can contribute to an error
  streak. Oversized or unverifiable data does not become an identical observation.
  Fingerprints never enter the live alert or persisted anomaly.

- **Progress Lease**: Track objective progress per scope in windows of `50`
  non-lifecycle tool calls (`HUB_PROGRESS_LEASE_WINDOW`), tripping soft-brake
  checkpoint wrap-up after `3` consecutive zero-progress windows
  (`HUB_PROGRESS_LEASE_MAX_ZERO_WINDOWS`, nudging at `max - 1`). Meaningful file
  mutations (`edit`, `create`, `apply_patch`, etc. with distinct signatures),
  commit/push/PR milestones, passing verification runs, or strictly decreasing
  failure counts renew the lease so legitimate complex tasks are never killed by
  a crude low fixed call cap.
- **Monotonic Convergence Detection**: Track normalized failure fingerprints and
  parsed failure counts across verification/execution attempts (default limit
  `3`, `HUB_CONVERGENCE_WINDOW_LIMIT`). Repeated identical failure fingerprints
  without strictly decreasing failure counts nudge at `limit - 1` and trigger a
  soft-brake checkpoint at `limit`; strictly fewer failures or a passing check
  resets the streak and renews the progress lease.
- **Soft-Brake Checkpoint**: Progress-lease and non-converging-rework wrap-ups
  emit a structured `checkpoint` payload (`reason`, `action`, `requiredFields`,
  `graceAttempts`, `graceMs`) instructing the agent to preserve/commit verified
  incremental work and report the concrete blocker before hard-tripping on
  continued non-lifecycle tool calls.
- **Root tool calls**: warn at `150` (`HUB_TURN_TOOL_CALL_WARN`); hard cap
  defaults to `0` (`HUB_TURN_TOOL_CALL_CAP`, disabled by default so productive
  multi-phase turns rely on loop/progress-lease/convergence guards unless an
  operator opts in).
- **Single subagent steps** (Copilot CLI/SDK JSONL/SDK stream, unthrottled per
  non-lifecycle `tool.execution_start`, classified by role via `classifySubagentRole`
  checking explicit `agentType` then `label`):
  - Explore/research/audit subagents (`explore`): warn at `50`
    (`HUB_EXPLORE_SUBAGENT_STEP_WARN`); hard cap defaults to `0`
    (`HUB_EXPLORE_SUBAGENT_STEP_CAP`).
  - Critic/review subagents (`critic`, including `rubber-duck`): warn at `60`
    (`HUB_CRITIC_SUBAGENT_STEP_WARN`); hard cap defaults to `0`
    (`HUB_CRITIC_SUBAGENT_STEP_CAP`).
  - General subagents (`general`): warn at `80` (`HUB_SUBAGENT_STEP_WARN`); hard
    cap defaults to `0` (`HUB_SUBAGENT_STEP_CAP`).
  - Implementation subagents (`implementation`, e.g., `general-purpose`, `impl`,
    `refactor`, `cleanup`, `prN`): warn at `120`
    (`HUB_IMPLEMENTATION_SUBAGENT_STEP_WARN`); hard cap defaults to `0`
    (`HUB_IMPLEMENTATION_SUBAGENT_STEP_CAP`).
- **Progress-aware step budget alerts**: When a root turn or subagent hits its
  step warn threshold while actively making objective progress (`leaseRenewals > 0`,
  `zeroProgressWindows === 0`, convergence streak `< 2`), the guard downgrades the
  notice to an informational `*_progress_info` event (`severity: 'info'`,
  `stage: 'progress_info'`) with no model wrap-up nudge and does not pollute
  `turnTelemetry.runaway` / Anomaly Inbox. If progress later stalls, the real
  `*_warn` nudge still fires once.
- **Unconditional `stepStats` & `subagentToolBreakdown`**: `WebAgentHubBridge`
  unconditionally attaches `turnTelemetry.stepStats` (root tool calls, distinct
  `subagentCount`, `totalSubagentSteps`, `maxSubagentSteps`, `subagentStepsByRole`,
  lease/budget renewals, checkpoints) whenever any tool or subagent activity
  occurred—even on healthy turns with zero warnings—and attaches
  `turnTelemetry.subagentToolBreakdown` aggregated from subagent `step` /
  `tool_finish` events. Both `copilot-worker` and `dsh-plugin` (>= 0.2.148)
  populate root and subagent `stepStats` plus `subagentToolBreakdown`.
- **Repeated Critic subagent rounds in one turn**: warn above `3` (`2+1`,
  `HUB_CRITIC_ROUND_WARN=3`); hard cap defaults to `0` (`HUB_CRITIC_ROUND_CAP`)
  so legitimate multi-PR orchestration turns are not false-positively killed.
- Setting any budget threshold to `0` disables that individual budget check, not
  loop detection. Post-tool hooks deliver one-shot model notices without
  replacing existing interactive advisories. Once wrapping up, pre-tool hooks
  deny further work but preserve policy decisions and completion tools. A third
  work attempt, or renewed work after 15 seconds, aborts via `AbortController`;
  writing the verdict or ending normally does not. `runawayAlert` remains
  compatible and distinguishes loop nudges/wrap-up/aborts from budget warnings,
  soft caps, and existing cap breach codes. Alerts never record activity, and
  breaches preserve partial text, `externalSessionId`, and `runaway_turn`
  Anomaly Inbox telemetry.
- **Runtime gaps**: SDK hooks handle root and tagged child calls. DSH can inject
  notices and deny tools on turns with confirmed prompt ownership and scoped
  hooks, but does not publish child call/lifecycle events to the parent. For
  ACP, CLI JSONL and DSH turns without scoped hooks, alerts are advisory and the
  grace allowance counts subsequent observed work calls instead of denials.


## Non-blocking per-turn upgrades

Copilot worker 0.2.53 and DSH plugin 0.2.43 run capability-pack Git commands
and heartbeat workspace inspection asynchronously. Their inspection/sync APIs
must be awaited; synchronous injected Git mocks remain supported. Concurrent
syncs of the same pack directory are serialized across worker generations by an
exclusive filesystem lock. A bounded lock wait degrades explicitly without
reading a partially synchronized cache. Locks are released on completion and
handled Git failures; a lock left by a forcibly killed process is not stolen.
After verifying that no worker is syncing that pack, an operator may remove its
`.hub-capabilities/<id>.hub-sync.lock` file to recover. Toolchain probes retain their
existing background-worker isolation on both adapters.

The shared bridge reports active/preparing turns and queued session IDs at turn
transitions and heartbeats. Copilot forwards these snapshots over supervisor IPC;
DSH keeps its existing runtime drain mechanism (no Copilot supervisor IPC).
Status queries try three times with a five-second timeout per attempt and
300/800 ms backoff. Only a connected current worker's snapshot younger than
60 seconds may substitute after retries fail, and only for per-turn drain.
Missing, invalid, foreign-child, or expired snapshots still defer the upgrade.
Cached idle snapshots also use drain rather than interrupting potentially newer
work. Snapshot freshness is rechecked after downloading the release.

HTTP updates deliver the worker/shared changes automatically. An already-running
supervisor retains its loaded code until it is restarted; its retry/cache
hardening takes effect on its next launch. No host process is restarted by
publishing this release.

## Participant queues and capacity telemetry (2026-12-12)

Copilot worker 0.2.54 and DSH plugin 0.2.44 isolate execution by
`sessionId#p:participantId` whenever a participant is supplied, including the
host's default role. Direct chats retain `sessionId`. A queue is reserved before
asynchronous workspace preparation; different roles run concurrently, while
same-role requests remain FIFO. Native steering uses the participant key;
fallback steering cancels only that role. Sync, shutdown persistence and stale
recovery retain the original room ID and participant attribution.

Shared heartbeats report `busy`, `status`, `activeTurnsCount`, `queuedTurnsCount`,
and a bounded `activeTurnIds` list. IDs include direct and work-order turns
from preparation through settlement, plus locally queued turns. Active counts
are occupied slots on the current worker; `busy` can stay true at zero local
slots while a previous worker drains. A shutting-down host or malformed/capped
inventory cannot prove absence. A replacement's validated inventory covers
other sessions even when `turnInventoryComplete` is false due to a named drain.
Diagnostic/upgrade `sessionIds` remain unqualified outer session IDs.
Room-scoped MCP controls reuse the first still-live participant session instead
of creating an unrelated idle SDK session; steering remains participant-exact.

`turn-concurrency.test.mjs` exercises both adapter types, including parallel
roles, same-role preparation races, steering/cancellation, recovery, draining,
sync, shutdown attribution and heartbeat counts.

### Host load and topology (2026-12-16, #162)

DSH 0.2.111 and Copilot 0.2.115 use a background worker every 15 seconds.
It reads [Node OS counters](https://nodejs.org/docs/latest-v22.x/api/os.html):
aggregate CPU time deltas and system memory used (`totalmem - freemem`),
rounded to 10% buckets. The heartbeat reads the cached summary without waiting
for sampling or disk I/O. CPU has no value before a valid interval; either
metric can be `unknown` independently. Samples expire after 60 seconds,
including on the server. `os.loadavg()` is not used (it returns zero on Windows).

Following the [machine ID privacy guidance](https://www.freedesktop.org/software/systemd/man/latest/machine-id.html),
the bridge uses no hostname, MAC, username, hardware ID or path as an ID input.
Adapters in the same OS account share a random seed in
`~/.web-agent-hub/machine-group.seed`; different OS accounts on the same host
can point `WEB_AGENT_HUB_MACHINE_GROUP_FILE` at one locally protected seed that
both can read. Do not copy the seed between machines. Only an opaque,
Hub-origin-scoped `machineGroupId` is sent. If the seed cannot be loaded or
created, grouping is omitted; the heartbeat still runs.

Recheck if the [Node worker](https://nodejs.org/docs/latest-v22.x/api/worker_threads.html)
packaging, freshness window or machine grouping scope changes. The host
telemetry tests cover counter resets/expiry and seed races; the API tests
enforce directory compaction, ACL and byte-budget behavior.

## Bounded execution traces and private capability packs

Copilot worker 0.2.54 and DSH plugin 0.2.44 retain the latest 80 tool/progress
steps in the shared bridge, including during per-turn drain. Every emitted step
increments `totalToolCount`; replay and live events also expose `totalCount` for
the existing Web client. Labels are ANSI-stripped, whitespace-normalized, and
capped at 160 UTF-16 units without splitting a surrogate pair. Repeated tool
invocations remain distinct steps. Steering, peer/queue notices, and file-upload
progress use the same accounting path; queued future turns do not increment the
active turn's count. Neither runner needs a separate trace cache.

Capability-pack HTTPS sync first checks active github.com authentication with a
bounded asynchronous `gh auth status` probe. When authenticated, child-process
Git configuration resets inherited credential helpers and enables only
`!gh auth git-credential`; no helper or credential is written to repository or
global configuration. Public HTTPS and existing noninteractive helpers remain
available without gh. Authentication/not-found failures retry via SSH with
`BatchMode=yes` and strict host-key verification; existing SSH access and trusted
host keys are required. No login, host-key acceptance, or write access is granted.

All Git network operations remain asynchronous, shallow, and timeout-bounded.
Branch/tag clones retain a shallow-fetch fallback for commit refs. Failed syncs
report fixed categories (`authentication_or_not_found`, `ref_not_found`,
`network`, `timeout`, `ssh_host_key`, `git_unavailable`, `local_io`, or
`sync_failed`), never raw process output, commands, URLs containing credentials,
or exception causes. Existing caches remain usable after a failed refresh.
Tests cover both adapter types, normal/draining replay, cumulative counts and
payload bounds, authenticated clone/refresh, SSH fallback with/without gh, real
clone configuration persistence, commit refs, and credential-leak regressions.

## Supervisor lifecycle telemetry

Copilot 0.2.54 adds a built-in stable-PID trampoline. After one authorized idle
restart from an older launcher, both HTTP releases and Git pulls can refresh
the delegated supervisor automatically without changing the VBS/task format.
Supervisor handover waits for all draining workers and a fresh explicit idle
status; cached `active-sessions` can trigger a recheck, never authorize exit.
Git handover also rechecks tracked worktree cleanliness after the asynchronous
idle query, including timer and idle-event retries; uncommitted edits defer it.
The final idle-worker stop uses drain IPC without a forced-kill timeout, closing
the status-to-shutdown race if a turn arrives just after the idle response.
Release-supervisor crash rollback and restart-rate backoff live in the outer
trampoline, independent of worker rollback.

Release supervisors must explicitly export
`SUPERVISOR_DELEGATION_PROTOCOL_VERSION = 1` before the trampoline will delegate
to them. Legacy releases (including 0.2.53) still supply the Worker while the
new local Supervisor bootstraps the next compatible release. The same gate
applies to self-upgrade detection and previous-supervisor rollback targets.

HTTP publication and both worker/supervisor rollback paths hold one exclusive
`current.json.lock` across pointer reread, validation and atomic replacement.
If the pointer advances during a download, that stale publication is deferred.
Lock contention reports an error for retry; locks are not stolen from another
owner. An interrupted writer may leave a lock behind: after verifying no
supervisor is publishing/rolling back, an operator may remove that specific lock
file. A trampoline that cannot persist rollback still skips the failed release
in memory and starts the local Supervisor rather than repeatedly crashing.
That in-memory identity is forwarded as the internal
`COPILOT_SUPERVISOR_FAILED_RELEASE_DIR` to every delegated Supervisor, so an
unchanged rejected pointer cannot trigger repeated idle exit-75 handovers.
A different compatible release remains eligible.

`updateStatus` and `controlPlane` expose `supervisorVersion`, `supervisorSha`
(12 hexadecimal characters), `supervisorAutoUpdateCapable` and
`pendingSupervisorUpgrade`. Old workers may omit them. The shared heartbeat and
API allowlists preserve only these public scalars, never upgrade paths.
DSH retains its existing thin-shell handover; Copilot supervisor fields are
absent rather than invented for DSH. For both adapters, `drainingSessionIds`
keeps the host busy while `activeTurnsCount` still counts only this worker's turns.

### Bounded upgrade drain (verified_at: 2027-01-01)

Recheck when the bridge's inventory format or supervisor timeouts change.
As in [Kubernetes liveness vs readiness](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#liveness-probe),
being alive does not imply progress. The Copilot supervisor bounds drain independently
of IPC; [sending a signal is not proof of exit](https://nodejs.org/docs/latest-v24.x/api/child_process.html#subprocesskillsignal).
`supervisor-upgrade.test.mjs` checks lock release on exit rather than on timeout.
Hub protects named sessions for 60 minutes after replacement, not the entire host.
For missing pre-restart main turns silent for at least 30 minutes, the queue and sweep
share the execution receipt and `silent_work_order_stalled` alert. A still-locked
session cannot hot-resume: existing bounded same-repo reassignment or handback applies.
`session-queue-api.test.js` and `super-master-verifier.test.js` cover these paths.

## Query and turn deadlines

Both adapters use shared `ask_agents` async read-only queries: 75000ms by default,
clamped to 5000..120000ms. The bridge polls every second with HTTP requests
bounded to 15000ms and an overall local deadline of the query budget plus 5000ms.
Legacy synchronous terminal responses are returned without polling. Query or
transport failures remain explicit and preserve the latest available results.

Copilot turns use a 3600s base activity lease and default hard cap. Set `COPILOT_TURN_TIMEOUT_MS`
to a finite duration within 60000..7200000ms; invalid settings fail startup.
Recent tool/stream activity or pending approvals can renew the lease, but never
past the 3600s default hard cap (raised to the base lease if necessary).
The 600s idle timeout and existing hard-cap configuration remain in force.
DSH keeps its native runner lifecycle; the Copilot lease setting does not apply.

## GitHub profiles and on-demand login

`githubAuth.mjs` owns validated, bounded profile IDs and physical directories at
`~/.web-agent-hub/gh-profiles/<profileId>`. Directory junctions, credential-file
links/hardlinks, traversal, and Windows device aliases are rejected.
Case-only aliases of existing profile directories are rejected on every platform
so bindings cannot collapse into one Windows credential store. `default`
only probes the existing CLI configuration; management never changes it.
Background status probes require `gh auth status --no-refresh` (verified with
gh 2.107.0). If the installed CLI rejects `--no-refresh`, `--json`, or `--active`,
authentication stays unverified and the adapters do not retry with automatic
credential refresh enabled; instead they surface `cliUpgradeRequired: true` (with
a sanitized semver `cliVersion`), `gh_upgrade_required` in toolchain probes, and
the `cli_upgrade_required` operation status so owners know to upgrade `gh`.
Remote login uses the [GitHub device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)
without starting the GitHub CLI login command. Register an OAuth app, enable Device
Flow, and save its public Client ID once in the Owner's **GitHub 多账号治理** settings.
Copilot Worker and DSH advertise `supportsRemoteClientId` after updating and receive
the public ID for a login request. No client secret is needed. An adapter
can still use its host-local `HUB_GITHUB_OAUTH_CLIENT_ID` when the Hub does not
send an ID. For expiring credentials returned by Device Flow, the adapter
retains the Client ID and refresh token in the named profile's `oauth-state.json`.
Profiles created before this change keep working without that file, but need a
new Device Flow login to obtain a refresh token.

The adapter verifies the newly authorized account with `GET /user` before
atomically writing its single account to the named profile's `hosts.yml`.
Both credential files are written atomically with mode `0600`; on Windows
they inherit the host user's directory ACL. Keep that directory private.
The adapters refresh within 30 minutes of expiry or once after a GitHub 401,
including on an explicit refresh or a non-forced login. Workers sharing a local
profile serialize refreshes under a PID-owned lock (recovered only once its
owner exits) and save rotated OAuth state before replacing `hosts.yml`.
Interrupted writes can recover on the next probe.
Network failures preserve credentials; a rejected or expired refresh token
requires reauthorization. Heartbeats expose only `refreshable`,
`tokenExpiresAt`, and `lastRefreshedAt` from the lifecycle state.
Logout deletes both isolated credential files. Upstream `gh` activation can mutate the
shared keyring even with `--insecure-storage`, so neither login nor logout
invokes it. No global Git configuration, parent environment or native account
is changed. A named profile that is also selected by the host's default
`GH_CONFIG_DIR` remains read-only.

Both adapters watch named `hosts.yml` and `oauth-state.json` and native `hosts.yml`
updates for the same OS user.
After a short debounce they re-probe auth and refresh Hub heartbeat and Git/toolchain
readiness. If directory watching is unavailable, the next snapshot read still
checks for changes on disk. A normal login request reuses an already verified
account (matching the expected login if specified) without requesting a device
code. The explicit management action to reauthorize an already signed-in account
still starts Device Flow. Requests already in flight before credentials are saved
are not coordinated across processes.

Contract checked 2026-12-13 against [gh 2.107.0 account activation](https://github.com/cli/cli/blob/v2.107.0/internal/config/config.go).
Revisit when gh offers a supported per-profile keyring boundary; a file-storage
flag alone is not that boundary.

Both adapters use shared heartbeat `githubAuth` and `github.auth_start`,
`github.auth_cancel`, and `github.auth_action` (`refresh`/`logout`) events.
Commands must target this host. Operations are single-flight, replay-protected,
cancellable by operation ID. Status delivery retries transient failures without
cancelling authorization.
Only fixed messages, sanitized account summaries, the exact
`https://github.com/login/device` URL, and a complete `XXXX-XXXX` code are sent
to `/api/github-auth/hosts/{hostId}/operations/{operationId}/update`.
No CLI output or credential-file contents are sent to the hub.

Per-turn `githubBindings` (or bridge-level defaults) accepts an object mapping
`owner/repo` or `owner/*` to profile IDs or `{profileId}` objects, or an array
of `{repo, profileId}`. Exact bindings win. Without a binding, a safe existing
profile directory named after the GitHub owner can be used. Configure an explicit
binding for differently named profiles.
For headless hosts, set `HUB_GITHUB_REPO_PROFILES_JSON` locally in the adapter
process, for example `{"example-team/private-pack":"pack-reader"}`. This map can
also use `owner/*` and applies to both adapters' turns and read-only capability
pack sync. Turn bindings take precedence for turns; a capability pack uses only
host bindings and its selected isolated profile, not a binding from the turn.
Part 2's host-projected `githubContext.repo` takes precedence, followed by
`projectRepo` (a string or `{repo}`), then local workspace Git metadata.
Copilot SDK, ACP and CLI children compose Azure/GitHub environments and remove
token overrides, including
case variants on Windows. Copilot's effective engine token is preserved as
`COPILOT_GITHUB_TOKEN` (an explicit value wins), without restoring GitHub CLI
token overrides. Missing authentication still uses the isolated
directory so another account cannot leak in, but does not block conversation.
The host asynchronously sends deduplicated session/turn-scoped status to
`/api/github-auth/hosts/{hostId}/status`; a 404 before Part 2 deployment is silent.
Steering across profile changes preempts/queues instead of reusing the wrong
child environment.

DSH Cordis has no verified per-turn child-process environment seam. It receives
the same routing, management, heartbeat, status notification, and explicit
command-level `GH_CONFIG_DIR`/token-clearing instructions, but those instructions
are not runtime-enforced isolation or a security sandbox. The parent DSH
environment is never mutated. SSH identity remains separate from CLI auth.

On Windows, CLI discovery keeps inherited PATH first, then checks standard
install locations and a short-lived cache of the Windows registry PATH. This
does not change PATH for other applications or turn processes.

GitHub SSH push readiness is an identity check, not a repository or branch
permission check. On Windows the probe resolves OpenSSH through Git's own
environment. Simple executable overrides follow Git's precedence; wrappers and
shell commands with arguments are not executed. With the standard SSH target the adapters use a strict,
noninteractive handshake cached for ten minutes. A missing/mismatched identity
or an SSH alias, explicit port, multiple push URLs, effective host/port/proxy
override, or custom Git SSH command that the baseline handshake cannot verify is not
advertised as push-ready. See [GitHub's SSH handshake contract](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/testing-your-ssh-connection)
and [Windows registry read syntax](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/reg-query).
`default` remains host-local read-only discovery and is omitted by the cloud
profile allowlist. A merged commit is not proof that a live host has upgraded.

## Subagent live progress & adapter parity

- **Copilot CLI / SDK (`adapters/copilot-worker/src/runner.mjs`)**: Streams nested
  subagent events (`subagent.started`/`completed`/`failed` and `agentId`-scoped
  `tool.execution_start` / `assistant.intent`). The runner counts non-lifecycle
  subagent tool starts per `agentId` across throttle windows and includes
  `（第 N 步）` immediately after the subagent label (and `（共 N 步）` on
  completion/failure) so step counts survive the 160-character wire summary limit
  without inflating root `ToolTrace` step counts.
- **DSH Desktop (`adapters/dsh-plugin/src/subagentProgress.mjs`, >= 0.2.148)**:
  Subscribes to unscoped Cordis `subagent/start`, `subagent/end`, parent
  `subagent/catalog`, child `subagent/descriptor`, descendant `origin: 'subagent'`
  `session/event` (`tool/call` / `tool/result`), and throttled child
  `reasoning-delta` streams while keeping child prose (`text-delta`) and usage
  strictly isolated from the parent bubble. Emits the same `子代理启动/完成/失败`
  and `子代理 <label>（第 N 步）：正在调用 <tool>：<detail>` progress notes and
  unthrottled `onSubagentEvent` telemetry as Copilot without inflating root
  `ToolTrace` counts. Both adapters also share the Web UI running-tool silence
  duration (`静默 <duration>` after 60s without progress events) and interleaved
  prompt context (`正在回应：…`) as the uniform fallback.

## Bounded history sync & heartbeat event-loop isolation (#735)

Copilot worker 0.2.145 and DSH plugin 0.2.133 decouple session history replay
and workspace inspection from the heartbeat event loop:

- **Copilot CLI / SDK (`adapters/copilot-worker/src/historyReader.mjs`, `historyParser.mjs`)**:
  Removes the unbounded full-file `stat.size` fallback. Tail scans read backwards
  in non-overlapping 512 KiB chunks up to a hard 32 MiB / 4 s budget, pre-filter
  lines by top-level `"type"` at Buffer level before UTF-8 decoding/`JSON.parse`,
  drop oversized single lines safely, and preserve partial results when the scan
  budget is reached. Runtime reads execute inside a lazy `unref()`'d
  `node:worker_threads` worker (spawned with `execArgv: []`, idle auto-termination,
  per-request timeout/recycle, and explicit `dispose()` on shutdown) backed by an
  `(ino, size, mtimeMs)` LRU cache with append-only byte-delta updates and
  single-flight dedup. The 1.5 s watcher tracks forward byte offsets: zero disk
  reads while busy/draining or unchanged, and incremental `[offset, size]` reads
  up to the last complete `\n` when idle. Both `historyParser.mjs` and
  `historyReader.mjs` are registered in `adapters/copilot-worker/src/releaseBundle.mjs`.
- **Shared bridge & dual-adapter parity (`adapters/shared/bridge/transport.mjs`, `workspace.mjs`)**:
  `WebAgentHubBridge._syncSession` honors `payload.liveOnly === true` for
  non-relay sessions (replaying `turn.state` without invoking `readSessionHistory`)
  and coalesces concurrent per-session history reads via single-flight promises
  while evaluating each caller's `knownHistoryRevision` independently. Active
  streaming Web polls send `syncMode=live` (cloud sessions only; `relayOnly`
  sessions still run full relay sync). DSH inherits both mechanisms through the
  shared bridge (`readDshSessionHistory` already bounds returned history and
  closes Cordis readers in `finally`). Timed-out or rejected in-flight
  `getWorkspaceTree` heartbeats defer without repeating 1500 ms stalls.


# Web Agent Hub

Mobile-first Web Chat hub for remotely controlling local **GitHub Copilot** and **DeepSeek Harness (DSH)** agents on your own machines over **Azure Static Web Apps + Azure Web PubSub + Azure Storage**:

- **Frontend**: `web/` — Mobile-first PWA Web Chat (Strict CSP, zero `innerHTML`, zero-password **GitHub Owner + 10-min QR Passkey** login, unified **Agent Node Management**, streaming responses, image/file upload & download, approval cards, multi-agent group chat) deployed to **Azure Static Web Apps (`Free`)**.
  The sidebar uses a Machine -> Agent -> Workspace -> Session hierarchy: each agent subtree is indented beneath its machine, adapter types are secondary labels, and only the selected session receives a strong accent outline.
- **Backend API**: `api/` — SWA Managed Functions (`node:20`) providing `/api/health`, SWA GitHub owner auth, WebAuthn Passkeys, single-use QR invites, one-time host pairing codes (`POST /api/agents/pairing-codes` & `POST /api/hosts/pair`), dynamic Agent Node token auth, scoped **Azure Web PubSub (`Free_F1`)** `json.webpubsub.azure.v1` JWT negotiation, and **Azure Storage (Table + Blob)** durable history & attachment storage.
- **Adapters**:
  - `adapters/copilot-worker/` — Outbound-only local GitHub Copilot worker (`copilot-cli`): SDK-first (`@github/copilot-sdk`) with zero-dependency `copilot --acp` / `copilot -p --output-format json` fallback, owner-only default guardrail, `--disable-builtin-mcps`, `--secret-env-vars`, secret redaction, model ID validation, and read-only `~/.copilot/session-state/` history & busy-lock discovery.
  - `adapters/dsh-plugin/` — Self-contained zero-runtime-dependency DSH Cordis plugin (`dsh-web-agent-hub`) with per-member workspace sandboxing, role-based approval guardrails (`owner` / `family` / `kid`), and 120ms WebSocket delta batching.

## Architecture

```mermaid
flowchart LR
  Phone["Mobile / Web PWA<br/>https://<your-swa>.azurestaticapps.net"]
  SWA["Azure SWA Free + Managed API<br/>(Health, Auth, Pairing, Sessions, Attachments)"]
  WPS["Azure Web PubSub Free_F1<br/>json.webpubsub.azure.v1<br/>(20 conns, 20k msg/day)"]
  Storage["Dedicated Azure Storage<br/>Tables + Blob (Durable Truth)"]
  Worker["Local PC: copilot-worker / dsh-plugin<br/>(Outbound-only HTTPS + WSS)"]

  Phone <-->|"HTTPS (Auth / History / Uploads)"| SWA
  Phone <-->|"WSS (Live Deltas / Approvals)"| WPS
  SWA <--> Storage
  SWA -->|"REST Publish turn.start"| WPS
  Worker <-->|"Outbound WSS (host:<id>)"| WPS
  Worker -->|"HTTPS (Heartbeat / Persist Reply)"| SWA
```

## First Azure Deployment

Deploy into a **blank Azure Subscription** using Bicep + `azd`, `az deployment`, or `scripts/provision-azure.ps1`:

```powershell
# Option A: Azure Developer CLI (azd)
azd env new my-agent-hub
azd env set AZURE_LOCATION eastasia
azd env set HUB_OWNER_GITHUB_LOGIN <your-github-username>
azd provision --no-prompt

# Option B: PowerShell provisioning script
.\scripts\provision-azure.ps1 -OwnerGithubLogin <your-github-username> -ConfigureSettings -GenerateInitialHostToken
```

Provisioning does not upload the app. For a new, unused site, run `scripts/bootstrap-swa.ps1` as described in the [deployment guide](docs/deployment.md#3-deploy-web--api--verify-health). Use the protected workflow for updates.

Then pair your local `copilot-worker` in one command (no manual JSON editing):

```powershell
node scripts/pair-copilot-worker.mjs --hub https://<your-hub> --code <pairingCode> --write-env --smoke-test
```

See **[`SETUP_BY_AGENT.md`](SETUP_BY_AGENT.md)** for the full non-interactive runbook (including prerequisites, Free Tier & Storage cost boundaries, smoke checks, and cleanup).

### Copilot SDK turn pool

Worker 0.2.115 keeps up to four SDK clients in the turn pool (`COPILOT_WORKER_TURN_POOL_MAX`).
Idle sessions detach after 10 minutes (`COPILOT_WORKER_SESSION_IDLE_MS`), while clients
retire after 15 minutes (`COPILOT_WORKER_CLIENT_IDLE_MS`). A session TTL above the
client TTL is reduced to the client TTL.

Local `runner.getPoolStats()` counts each lease as a session hit, a client-only hit,
or a cold start (including overflow). It counts capacity evictions separately from
idle timer detachments and retirements. These counters are not sent in host heartbeats.

## Local Verification and PR CI

Attachment names are allocated case-insensitively (`image.png`, `image-2.png`, ...).
The web composer reserves names across pending and concurrent batches while preserving
folder paths; both adapters independently avoid existing upload files and ZIP extraction
directories. Web protection takes effect after SWA deployment and page refresh. Host-side
protection requires the updated adapter runtime (DSH >= 0.2.36 / Copilot worker >= 0.2.45);
supervised hosts can apply it automatically without restarting the desktop.

Fast verification requires Node.js `>= 22.1`:

```powershell
npm run verify:fast
```

Fast verification uses Git changes to select checks and strips inherited
`COPILOT_WORKER_*` variables. It targets feedback within 60 seconds, without
running Playwright or other real-browser suites. Non-browser fast verification
runs independent stages in parallel, including on Windows. Set
`HUB_LOCAL_CI_SERIAL=1` only to diagnose differences from a serial run.
Use `npm run verify:fast -- --dry-run`
to inspect the plan; `--base <ref>` overrides the change baseline and `--files <csv>`
supplies explicit repository-relative paths. Without a trusted main baseline,
fast mode runs all non-browser core checks; pass `--base HEAD~1` explicitly to
check just the last commit and worktree changes. Affected API/Web contract tests
run even when their test files live in the other suite.

Adapter guardrails compare release versions with the target commit, not just
the branch point. If both sides independently claim the same new adapter
version, use a newer version; runtime-only edits can keep the existing version.

For Git-discovered, API-only changes, local fast mode follows static CommonJS
and ESM dependencies in reverse to run affected API tests, including changed
and newly added standalone tests. Pinned legacy tests with opaque dependencies
run in every slice; unchanged, audited Azure loader stubs keep their static
edges. A changed pin, unknown dependency, removal or rename,
non-JavaScript input, or missing test consumer triggers the full API unit stage
with a reason. Slices run real tests without receipt reuse, retain the export
guard, and fail if the Git or graph inputs change during execution. Cloud CI
continues to run the full API suite.

Use `npm run verify:fast -- --with-browser` for probe changes or browser debugging,
or `npm run verify:fast -- --full` to reproduce all six stages locally (equivalent
to `node scripts/verify-ci-local.mjs`, with sanitized child environment). See the
[UX probe setup](scripts/ux-probe/README.md) for browser prerequisites. Full GitHub
Actions PR CI and an independent Critic `VERDICT: PASS` are required for merge.

Fast and full local CI share a machine-wide semaphore across worktrees at
`~/.web-agent-hub/locks/verify-ci-local.lock/` (one slot by default). Set
`HUB_LOCAL_CI_CONCURRENCY=2` consistently across worktrees to allow two runners,
or explicitly bypass it with `HUB_LOCAL_CI_NO_LOCK=1` (`--no-lock` is also
available when invoking `verify-ci-local.mjs` directly).
Waiting runners report progress every 30 seconds. Each slot records its PID,
working directory and start time; dead owners and leases abandoned for 30 minutes
are reclaimed. Live runners renew their leases and release on exit or interruption.
Fast mode caps parallel test files at four per stage; browser and full runs
keep the existing sequential execution within each stage.

Host heartbeats report `activeTurnsCount` and `queuedTurnsCount`. The API retains
the compatibility `busy` signal for active or draining work. A busy-only legacy
heartbeat leaves the active count unknown rather than inventing a count. Automatic
routing preserves authorization, health and capability gates, then prefers hosts
with fewer active turns. The count alone never makes a healthy host ineligible.
Normal game turns retain their assigned host. Verifiers prefer independent machines
and retain the existing same-host fallback in a separate readonly session.
Older heartbeats remain compatible.

`git_readonly` lets direct chat, voice and background research on DSH and Copilot
inspect a bound local Git workspace without a shell or remote provider. Use `log`
(default 10, maximum 30, optional literal `grep`), `show` (`ref`, optional
`statOnly`), `status`, `diff_stat` (`baseRef`, optional `headRef`) or `blame`
(`path`, `startLine`, `endLine`, up to 120 lines). Paths are literal, relative
to the repository root and confined to the workspace. Output is redacted and
bounded. No-tools turns and unbound workspaces do not receive the tool.

`get_quick_summary` (DSH and Copilot) reads `GET /api/readonly/quick-summary`
with a member cookie or host token and owned `sessionId`. Choose `preset=all`,
one preset, or comma-separated `sections`: `device_health`, `disconnect_trace`,
`session_stats` (`targetSessionId`, `turns=1..100`), `model_routing` (`windowHours=1..168`),
`voice_e2e`, `work_orders_prs` (compact by default). For order details use `workOrderId`,
`workOrderStatus=all|active|pending|blocked|closed`, `query` (ID/title/repo/PR), or
`includeDetails=1` (tool: `true`); `limit=1..20` defaults to 10. Filter PRs by `repo`,
`prNumber` or `prState=open|closed|all`. Voice details require a live device grant and
a complete Owner match. Stop on `VOICEPRINT_REQUIRED`; check `sectionStatus`, `truncated` and `cache` (10–60 s).

In `device_health`, `observedAt`/`ageMs` describe the gateway heartbeat, not the battery.
Check `hardwareObservedAt`/`hardwareAgeMs` for telemetry and `batteryUpdatedAt`/`batteryAgeMs`
for the last battery reading. `hardwareStale` and `batteryStale` flag samples older than five
minutes; a null age means unknown. `batteryVoltageMv` and `uptimeS` are last reported values.

Heartbeat queue recovery treats an explicit `activeSessionIds` list (including
older draining workers' sessions) as authoritative over the new worker's idle
flag and restart timestamp. Idle-only orphan recovery waits for a 60-second turn
grace period, records `queueActiveTurns[turnId].idleObservedAt`, and requires
another idle observation at least 25 seconds later. Since 2026-12-15, a complete
heartbeat from a host that restarted after the turn began can start that
observation immediately; it still needs the second idle report. Reported session
or turn activity clears the observation, and legacy heartbeats without a session
list still use the host idle flag. The drain-window and hard-timeout fallbacks
remain unchanged.

Stopping a work order marks verification `stopped`, clears verification alerts
and retry intent, and cancels/archives its isolated verifier. Late verdicts are
rejected and automated verification/rework does not resume. Explicitly stopped
orders belong to the completed digest unless human approval is still pending.
An authorized human retry (or an otherwise valid human append) starts a new
execution and clears the stop marker atomically; old turn receipts cannot finish
that new execution. Automatic rework remains fenced at dispatch boundaries.

## Branding and role labels

The Hub owner can change the product name, optional subtitle, and English and
Chinese labels for Chief, Lead, Builder, and Reviewer in **Settings → Appearance
→ Branding & role labels**. Preview changes before saving, or use **Reset to
defaults** to restore Manifest / 妄想成真 and the default Chinese role labels:
赛博智囊 (Chief), 赛博灯神 (Lead), 赛博牛马 (Builder), and 审校员 (Reviewer).
Saving updates the current page immediately; other clients see the new labels
on their next load. The installed PWA name remains Manifest; chat history,
access roles, and adapter protocols are not changed.

Signed-in members can `GET /api/settings/branding`. Owners can `PATCH` it with a
partial `{ "brand": { "en": "New name" }, "roles": { "chief": { "en": "Guide" } } }`
or `{ "reset": true }`. Set `brand.subtitle` to `""` to hide it. The login page
receives only the public `brand` fields through `/api/auth/me`; role overrides
are returned only to signed-in members.

## Queued Messages

The browser-only queue supports drag handles and move up/down/to-top buttons within
the current session. Collapse remembers its preference and shows the next message;
expanded lists scroll internally. Inline editing preserves replies and attachments.
Enter saves, Shift+Enter inserts a newline, and Escape cancels. Automatic sending
pauses for the edited session until save, cancel, or removal; manual steer is also
disabled while editing. Queued messages remain in memory, not across page reloads.
These controls apply equally to DSH and Copilot sessions without adapter updates.

The chat toolbar keeps one-tap file attachment and moves folder upload, MCP
Settings, and execution mode into **More**. Its badge identifies the selected
execution mode. The reasoning icon names the current choice on focus and in
its menu. Edit conversation model and reasoning preferences in the composer;
Super Master settings still manage the host, orchestration, and authorization.
Menu buttons support Enter/Space, arrow
navigation, and Escape to return focus without interrupting an active turn.

### Live turn progress

Single chat, Super Master, and Group Chat show a live turn beneath its latest
owned reply. The running or queued status and live timer sit below the turn
timeline, outside its text and tool groups, and clear when the turn ends.
A tool's completion belongs in the execution trace, not the turn
status. Running-tool counts appear only when all calls in the trace are
accounted for. Group Chat still shows each participant separately; Super Master
collaboration receipts remain separate from chat execution. Static turn durations
appear only on messages with a confirmed turn outcome, not on intermediate
replies, even after history is replayed.

When a non-empty turn completes, its streamed answer stays visible while the
composer returns to idle. The saved reply replaces it in the same conversation
turn without a duplicate; Group Chat also matches the replying participant.

On reconnect, unkeyed native history can follow a direct turn only within a
visible, timestamped prompt window. Replayed messages stay above the current
live row without assigning unattributed progress to that turn. Direct chat
reconciles native user echoes with the original Hub prompt after removing host
GitHub and Azure execution context. Tool-only fragments between a visible
prompt and its reply share one execution trace, using the counts and steps
available from the host. If the room
reports idle without a per-turn outcome, its unconfirmed streams stop timing
until realtime activity resumes or a terminal result arrives.
The live timer is not an accessibility announcement.
These rules address the gaps identified on 2026-12-14 using [AI SDK request status](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot#status)
and [WCAG 2.2 status messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html).

**2026-12-15 — Direct history replay.** Legacy Worker text is sliced at 3,000
characters before trimming. Recover whitespace at that boundary only when the
host template accounts for it; do not reparse modern, source-checked display
text. Match native echoes in conversation order after reserving proven IDs.
An already bound alias is not a newer message when viewing an older page.
After an interruption without a reply, the terminal notice or the next
identical Hub prompt closes the earlier echo's match window. Hub sequence takes
precedence over a queued prompt's earlier enqueue timestamp during replay.
Direct-chat completion receipts retain only steers bound to that host and
parent turn. For older receipts, Copilot history's explicit steering marker and
a matching prompt and completion window can recover the display association.
DSH history has no equivalent interaction marker; it uses the saved turn IDs
or the existing prompt identity checks without guessing a legacy steer.

**2026-12-14 — Shared timeline interactions.** The [shared embed engine](docs/research/2026-12-12-shared-embed-engine.md)
and [session queue](docs/research/2026-12-session-queue.md) contracts still apply:
rendered messages are not execution context ([AI SDK UIMessage](https://ai-sdk.dev/docs/reference/ai-sdk-core/ui-message)),
and equivalent chat entry points share interaction semantics ([VS Code chat](https://code.visualstudio.com/docs/chat/chat-overview)).
All three modes use the same timeline ownership for whole-turn copy and the same
copy control for visible live output. Only a stable message can be quoted.
Without an owning prompt, a reply still has its individual actions but is not
included in a nearby turn's copy or timing estimate. An explicit steer may
move the display anchor without redefining when execution began. Room routing,
participants and mentions, Super Master receipts, and direct host controls stay
mode-specific. The browser fixture replays the same DSH and Copilot events in
all three modes; no execution inputs or transport are changed.

### Session chat preference storage

The session author can save requested preferences on an editable Hub-created
direct session (single chat, Project Lead, or ordinary Super Master, not an imported session)
through `PATCH /api/sessions/{sessionId}`:

```json
{
  "chatPreferences": {
    "model": { "expectedRevision": 0, "value": { "mode": "pinned", "id": "provider/model" } },
    "reasoning": { "expectedRevision": 0, "value": { "mode": "model-default" } }
  }
}
```

Send only the fields being edited, separately from other session settings. The
session list and successful PATCH return each saved field as `{revision, value}`;
an absent field starts at revision `0`. A stale revision yields `409` without
applying any field in the patch. A `null` value clears the override, not its
revision. Model intent can be `automatic` or `pinned`; reasoning intent can be
`adaptive`, `model-default`, or `pinned` with an `effort`.

The composer saves these fields without writing global reasoning policy or
per-host model defaults. A missing or cleared field inherits the existing
choice, including the legacy Super Master model and reasoning policy. Selecting
**默认模型（自动）** uses the host default even after a pinned turn. Selecting a
specific model pins it for later turns unless the request explicitly sends
`model`. Queued turns without an explicit model use the preference at dispatch.
An unsupported Super Master pin falls back to the host default without clearing
the pin. The host-reported model list is not account authorization. Existing
hosts need a bundle that supports the explicit reset for warm sessions.

Project Lead receives Project Context in runner input; native history and chat
bubbles strip that block. Ordinary chat's model-default reasoning does not add
an effort argument. Saved Super Master reasoning intent is not applied (#44).
Ordinary chat keeps the existing DSH and Copilot support for saved reasoning
and one-turn overrides, including queued sends. The legacy Super Master
one-turn reasoning override is only for immediate sends. Failover may carry
that request to another host without revalidating the effort; queue and steer
reject it before clearing the draft.

Project Lead follow-ups, stalled dependencies, and WatchBatch reports start
scoped background turns, not Chief turns. Human sends queue behind a Project
wake already exposed to a host. The Project directory includes in-flight orders
from the current and archived phases of the same Project; use the order's
`roomId` with the status, follow-up, append, or stop tool. Queued orders from an
archived phase are retired rather than dispatched.

## Agent Games

The game lobby supports **Undercover** (existing rules and APIs unchanged),
**Sandbox RPG** (an open-ended director sandbox), and
**Werewolf**, a nine-seat game with three wolves, three villagers, a seer, a witch,
and a hunter. Mix online DSH/Copilot nodes and models or auto-fill the AI lineup.
Games share the registry in `api/src/lib/gameRegistry.js`; Werewolf rules, prompts,
and allowlisted projections live in `gameWerewolf.js`.

Sandbox RPG (`gameSandboxRpg.js`, `web/sandbox-rpg.js`) offers **Space Cats**,
**Magic Forest Academy**, and **Rainbow Detective Town** templates. Customize the
world, scene, tone, and 2–6 AI characters, then step or explicitly start continuous
play. Voice/text, playback speed, stop, and public-line replay reuse existing audio.
Character goals and private whispers are visible only to the director and their
own AI prompt, never other characters' prompts or public projections.

`POST /api/games` accepts `gameType: "sandbox_rpg"`, `templateId` (`space_cats`,
`forest_academy`, `rainbow_detectives`), `title`, `worldSetting`, `toneRules`,
`sceneState`, and optional `customSeats` with `name`, `roleTitle`, `personality`,
`publicBio`, `secretGoal`, `hostId`, `model`, and `voice`. At least one accessible
online node is required. `/step` runs one character and stays paused, including
after reopening; only an explicit `{continuous:true}` step retains continuous
play. `/action` accepts:
`{type:"event",text,sceneState?,seatId?}`, `{type:"whisper",seatId,text,prioritize?}`,
`{type:"nominate",seatId}`, `{type:"config",title?,worldSetting?,toneRules?,sceneState?,seats?:[{seatId,...characterEdits}]}`,
or `{type:"set_paused",paused}`. Events prioritize the explicitly selected or first
named character; whispers prioritize their recipient unless `prioritize:false`.
Edits apply on the next step and invalidate in-flight results. All endpoints use
existing member ACL; authorized views are director-only, with no public spectator
sharing in this MVP. Autoplay runs while the game is open and visible, not as a
server daemon. History retains the latest 48 public events and eight whispers per
character; prompts use the latest 16 public events. Failed agents visibly pause
instead of generating substitute dialogue. No host update is required.

Werewolf runs one wolf-chat round, sealed wolf votes, seer inspection, witch action,
dawn, optional last words/hunter shot, ordered speeches, and exile voting.
Wolf ties resolve by lowest seat number. Exile ties have exactly one PK round;
another tie means no exile. First-night victims and exiled players get optional
last words. A poisoned hunter cannot shoot, even when also attacked by wolves.
The witch **cannot self-save on any night** or use both potions on one night;
after the antidote is spent, subsequent knife targets are hidden. Dawn announcements
never disclose the cause of death. Good wins when all wolves are eliminated;
wolves win when all villagers or all special roles are eliminated.

Choosing a human seat permanently locks participant access for that game, even
after death. In-progress god-view requests are rejected and seat takeover/mode
switching is disabled. Only an AI-only spectator game permits switching between
blind and god views. Finished games reveal all roles and channels for replay.
Every AI prompt uses the same seat-scoped projection: public dialogue, its own
private records, and wolf teammates/chat only for wolves. Both existing adapters
reuse the shared bridge's isolated `game_<gameId>_<seatId>` / `no_tools` execution;
no adapter update is needed.

`POST /api/games` accepts `gameType: "werewolf"` (omitting it still means
`"undercover"`), `playMode`, optional `humanSeatId`, and the existing lineup fields.
Werewolf agent replies may include explanatory text or Markdown fences around
their JSON action; extracted objects still pass the full game-rule validation.
Offline reassignment and transport failover prefer idle online hosts, then lower
capacity utilization, while retaining the assigned host for normal turns and
same-host validation retries. Safe-default diagnostics are recorded with the
acting seat in `channels.god_log` only, never as technical public-channel notices.
Use `GET /api/games/{gameId}?view=auto|blind|god` for projected state.
`POST /human-action` accepts `action`, the current numeric `revision`, and the
applicable `text`, `targetSeatId`, `save`, or `poisonTargetSeatId` fields.
Actions are `wolf_chat`, `wolf_kill`, `seer_check`, `witch_action`, `hunter_shoot`,
`last_words`, `speak`, and `vote`. Empty wolf chat/last words, neither potion,
or a null hunter target skip that optional action. `/step` (alias `/advance`)
executes one AI action or automatic transition; `/stop` pauses, and `/start`
returns the already-created game. Existing `/action`, `/human-speak`, and
`/human-vote` are also supported. Human mutations require the current revision;
stale/repeated submissions return an error instead of applying twice.
Agent replies must match the active turn, seat, and assigned host.
Werewolf uses revision-checked turns plus storage ETags across API workers.
Day/PK steps collect all pending AI ballots concurrently across hosts and
sequentially within each host, then commit once; human ballots are never filled
in or skipped, and votes remain sealed until everyone has voted. When all living
wolves and the seer are AI, the remaining wolf choices and seer check run
independently in one step. Results commit in ritual order before the witch acts;
any human wolf/seer retains the sequential night flow. All Werewolf turns use
compact seat-scoped prompts and the shared zero-tool, no-MCP, no-skills protocol.
Realtime `game.changed` messages contain only the game ID and revision; viewers
re-fetch their projected state. AI errors retry once, then use an explicitly
announced safe default so a missing node or malformed JSON cannot strand a game.

## Read-only and No-tools Sessions

Readonly execution and Super Master `localEditPolicy: readonly/orchestrate_only`
share a deny-first local policy. File reads, URL access (`kind: url`), searches,
known GitHub read tools, and MCP requests explicitly marked `readOnly: true` are
allowed. Write/shell requests and known mutating tool names are denied even when
their other metadata claims read-only access. Registered Hub orchestration tools
remain available; remote dispatch is not permission to modify the local workspace.
Managed human-approval requirements and sandbox bypasses are never auto-approved.

Copilot worker >= 0.2.48 requires SDK >= 1.0.34 for restricted modes, including
game `no_tools` isolation. Create/resume hides local write, shell, code-execution,
and unrestricted subagent tools and appends the policy to the system message.
Policy denial uses `denied-by-permission-request-hook` with `message` and
`interrupt: false`, not the user-rejection/cancellation path. No-tools sessions
set `availableTools: []`, register no Hub tools or skills, and disable built-in
agents. ACP/CLI have no equivalent session tool-filter contract, so restricted
turns use the SDK and fail explicitly if it is unavailable.

DSH plugin >= 0.2.38 uses agent-scoped `tools.restrict`, `tools.guard`, and
`tools.presentAs('native')` to hide inherited unsafe tools without affecting other
Desktop agents. These APIs are required for restricted modes. DSH cannot mask
tools registered directly in the same scope; if unsafe scope-local registrations
remain, it fails explicitly and requires a fresh restricted session. Native DSH
approval `rejected` denies one call without cancelling the turn. Both adapters
report terminal errors/aborts even after partial output; the bridge never emits
successful completion after cancellation.

`verify_task` accepts optional `blockerCategory` (`interactive_auth`,
`new_secret_or_credential`, `l3_human_approval`, `host_offline_unreachable`, or
`self_heal_exhausted`), `checkedControlPlanes` (string array), and
`whyNotSelfHealable` (string). These fields are sent to the verification endpoint
only when supplied; existing verification calls are unchanged.

Copilot heartbeats include compact `controlPlane` telemetry: the actual running
source (`http-release` or `local-checkout`), whether its supervisor auto-updater is
enabled, and the latest successfully observed `skillBudget`
(`totalSkills`, `totalChars`, `budgetChars`, `exceeded`). The budget reuses the
existing SDK-turn scan; heartbeats never scan skill files. Before an eligible
SDK turn observes a complete budget, that optional summary is absent rather than
reported as zero. DSH and other bridge callers may supply `getControlPlaneInfo`;
without it, their existing heartbeat shape is unchanged. Telemetry is advisory,
not proof that an update or self-heal succeeded. The API persists only allowlisted
telemetry and exposes `agents[].controlPlane` in `get_global_directory`, adding
server-derived update capability, heartbeat liveness and version comparisons.
SDK dependency recovery serializes installers through an OS-owned local endpoint:
a named pipe on Windows (avoiding reserved TCP ranges), or a loopback listener on
other platforms. The lock is released automatically if its worker exits.

### Asynchronous Super Master asks (2026-12-12)

`POST /api/super-master/ask` remains synchronous by default (25-second maximum).
Opt in with `async: true` and `overallTimeoutMs` (or `timeoutMs`): the logical
budget defaults to 75 seconds and is capped at 120 seconds. Dispatch waits at
most three seconds for transport, not for agent answers. Responses include
`ok`, `pending`, `runId` and `run`; all-immediate failures return `pending: false`.
The dispatched event includes `timeoutMs` and `deadlineAt`.

Poll `GET /api/super-master/runs/{runId}` with the same member's credentials,
an owner cookie, or the originating Super Master host token. Polls finalize
completed or expired runs and upsert one stored chat message per run. Late
authenticated target replies replace timeouts, recompute status, refresh the
stored message and broadcast the new summary. The browser groups consecutive
batches from the same session and turn into one collapsed disclosure. Legacy
receipts without a turn can group only while adjacent and without conflicting
turns. Summary counts are per check (a source can be checked in multiple
batches), and the expanded card lists distinct identified sources and each
batch's original receipts and links. Late updates preserve the open card.
Poll/reply mutations use optimistic concurrency.
This cloud-only change does not upgrade either host adapter: legacy callers keep
the synchronous path; host-side async polling and runtime deadline enforcement
are a separate rollout.

An independent Copilot SDK ask scoped to `github-mcp-server` uses the built-in
read-only endpoint. On a compatible SDK/runtime pair, the worker verifies the
target's session inventory and provenance, starts only that target if it has
not been initialized, and checks its live read tools before sending the ask.
Missing or unverified state blocks the ask, without implying a host login
failure. Host and runtime policy still apply. The DSH runner does not support a
scoped MCP target and continues to reject that request.

### Super Master PR snapshots

On either adapter, `list_repo_pull_requests` returns a GitHub PR snapshot
without a delegated model call. The Hub requires the current Super Master
session and source message, and an exact GitHub repository reported by a
workspace the member can access. It returns one updated-descending page
(at most 30 PRs), with optional check-run counts for the first 15 head SHAs.
Missing or truncated check evidence cannot imply a pass. An unavailable
repository or check endpoint returns an error, not an empty snapshot. The
Hub reuses the repository-bound pre-merge read token if configured; use a
read-authorized host for other private repositories. Snapshot CI is not
pre-merge evidence or approval.

On both adapters, Chief can call `get_github_auth_status` to inspect sanitized
GitHub Auth heartbeats without dispatching an agent or reading credentials.
It requires an owner, the main Super Master session on an enabled host, and
its source message. It only reports accessible, enabled hosts.
`hostId` selects a host; `profileId` selects hosts
that report the named profile. Set `includeEvents: false` for current status
only. If the event budget is exceeded, `recentEventsTruncated` and
`recentEventsTotalCount` describe the omitted history; use a host or profile
filter if the summaries alone exceed the budget.

On Copilot, the restricted main session and a targeted GitHub ask request
only named read tools. A targeted ask fails before prompting if PR, Issue,
or Actions capabilities are missing or an unapproved tool is present.

### Super Master Project tools

On both adapters, the Owner's active Chief can use `list_projects` and
`create_project`. `GET` and `POST /api/super-master/projects` require the
bound host credentials and `superMasterSessionId` and `sourceMessageId` query
parameters pointing to the Chief session and its human input. Other sessions,
including Project Lead, cannot use these tools. The source must still be
bound to an active turn on that host.
Copilot and DSH check the current turn's registered Hub tool, not just its
name, before allowing it under `orchestrate_only`. Same-name external MCP
calls still follow the normal session policy; a scoped ask can list
Projects through its configured read-only MCP, but cannot create them.

`list_projects` excludes archived Projects unless `includeArchived: true` is
set. `repo` matches a normalized primary or additional repository; a blank
tool argument is treated as no filter.
`create_project` takes `name` and `primaryRepo`, plus optional
`additionalRepos`, `defaultHostId`, `description`, and `instructions`. It
creates a sidebar Project but does not provision a repository or a coordinator.
If an active Project already has that primary repo, the API returns
`409 PROJECT_PRIMARY_REPO_EXISTS` and the existing Project summary; an
archived Project with the same repo does not prevent creation.

Maintenance (verified 2026-12-18): Keep the duplicate check inside the
[Azure Table partition transaction](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions)
and its MemoryStore equivalent. If writes or
[tool schemas](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
change, run the concurrent-write and adapter registration regressions.

### Super Master work-order delivery evidence

Work-order execution sessions are omitted from the main sidebar. Open them from
their work-order cards or from direct session links.

For a single-repository feature, Super Master prefers one qualified Copilot
executor. A direct request defaults to one unified delivery per source message
and repository. Use `append_task` on the original order for corrections and
`get_task_status` for progress, not a second Critic or merge order. A competing
dispatch returns `UNIFIED_DELIVERY_EXISTS` with the original order ID once
persisted. An append associates its source message with that same executor.
The Hub also checks merge-only requests against independently confirmed
PR numbers and full head SHAs, including linked follow-ups.
Use `independentTask: true` for a genuinely separate parallel goal;
other repositories, linked dependencies (`dependsOn` or `followupOf`), recovery continuations,
explicit project rooms and legacy delivery retain their own routes. Routine
instructions to preserve existing gates do not raise reasoning effort by
themselves. This changes the Hub's requested effort, not the risk classifier
or approval rules. DSH still selects reasoning depth in its own runtime.

Completed Super Master replies list missing persisted follow-up receipts once
by ID, on a single line. Explicit validation or policy rejections do not
produce an unconfirmed-handoff warning. An ambiguous write still warns against
automatic redispatch or retry unless a later receipt confirms that handoff.

Primary and appended code turns carry the work-order ID and unified strategy
when negotiated. For `hub_unified_premerge` code delivery, Copilot SDK and DSH
expose `submit_pr_ready` for the current turn. Supply `prNumber`, `headSha`,
`riskTier` and `passedChecks` (names observed successful on that head).
The bridge derives the URL from the bound repository and stages structured
`deliveryEvidence` for the successful terminal receipt. A plain-text summary
is sufficient. Staging is not delivery, approval or permission to merge.

On completion, both adapters post `status: completed` and
`deliveryState: has_result`. Older hosts and Copilot CLI/ACP without custom
SDK tools can still send a standalone `pr_ready` JSON object or a fenced JSON block.
The Hub also accepts an older worker's final `assistant` receipt with `durationMs` and no status or
lifecycle markers. The authenticated host, execution session and turn must match
the assignment, and any supplied work-order ID must match before settlement or
append receipt storage. Failed, stopped, blocked or waiting replies cannot
supply PR-ready evidence.

The reply identifies a candidate, not a CI result. Before pre-merge review the
Hub independently reads GitHub for the bound repository and verifies an open,
non-draft PR at the exact head SHA and all five required GitHub Actions checks
from its `CI` pull-request run as completed/success. Unavailable PR or CI data
fails closed. Set `HUB_GITHUB_PREMERGE_READ_REPO` in the Hub environment to one
`owner/repo` or a comma-separated allowlist. Entries are case-insensitive,
trimmed, and deduplicated. `HUB_GITHUB_PREMERGE_READ_TOKEN` is sent only to
allowlisted repositories; use read-only Pull Requests, Actions and Checks
permissions scoped to those repositories for private PRs or higher rate limits.

Work-order dispatch and status report `verificationFallbackReason` when a
Super Master order uses `legacy_dual` instead of unified pre-merge. Resumed or
reassigned orders follow their own negotiated strategy: the Hub owns merge only
for unified pre-merge; otherwise the executor completes ordinary PR delivery
within the task's authorization and the repository's review and approval gates.
If GitHub denies the Hub cloud reader access to a legacy PR, the Hub routes a
full independent review to an online read-only verifier with matching workspace
or GitHub owner authentication, preferring a separate machine. An authenticated
GitHub MCP connection alone does not establish repository access. The verifier
must confirm the exact PR head, target branch, complete diff and required CI
using its own read access. With no eligible host the order enters lead triage;
transient GitHub read failures still retry. This fallback cannot authorize a merge.
`GET /api/health` reports the allowlist count and read-token presence in
`hubControlPlane` (not token validity). The owner's Super Master directory also
lists up to eight configured repository names and the metamonitor’s active-alert
count when its heartbeat is fresh. Neither surface includes credentials.

### Super Master escalation and self-healing (2026-12-12)

Strict verification now gates explicit `escalated` requests for Super Master
sessions, delegated orders and authenticated Super Master callers. A valid
`blockerCategory` is mandatory. An offline claim is rejected while any target
has a fresh online heartbeat. `self_heal_exhausted` requires nonempty
`checkedControlPlanes` (up to 8 distinct strings, 80 characters each) and
`whyNotSelfHealable` (up to 600 characters), or evidence with at least 30
non-whitespace characters and explicit `rootCause:` / `selfHealAttempt:` markers
(`根因：` / `自愈尝试：` also work). Metadata is stored as `escalationMeta`;
other verdicts clear it rather than retaining stale human-blocker claims.
The two-rejection automatic circuit breaker remains unconditional, and `light`
mode and ordinary member-owned room verification retain their existing behavior.

Older tools can put `blockerCategory: ...`, `checkedControlPlanes: directory,
source, release` and `whyNotSelfHealable: ...` on separate evidence lines (or
separate them with semicolons). Explicit fields take precedence over markers.
Strict failures are HTTP 400 `ESCALATION_CATEGORY_REQUIRED`,
HTTP 409 `ESCALATION_PREMATURE_HOST_ONLINE`, or HTTP 400
`ESCALATION_SELF_HEAL_EVIDENCE_REQUIRED`, with no work-order mutation.
The prompt requires checking the directory, source and authorized update/repair
paths before involving humans; neither telemetry nor marker syntax proves the
truth of a claimed diagnosis.

**Benchmark gap and executable guardrails:** [Kubernetes node conditions](https://kubernetes.io/docs/reference/node/node-status/#condition)
distinguish observed health from missing heartbeats; [Google SRE incident response](https://sre.google/sre-book/emergency-response/#what-to-do-when-systems-break)
uses a defined escalation process; [OpenTelemetry attribute limits](https://opentelemetry.io/docs/specs/otel/common/#attribute-limits)
bound attributes but do not by themselves guarantee a whole-response byte limit.
Previously heartbeat telemetry was discarded and escalation was unchecked.
API regressions now enforce the category/evidence decision tree, fresh-heartbeat
contradiction checks, both adapters, legacy markers and telemetry allowlisting.
The AI directory is a navigation index with a hard budget below
16,000 UTF-8 bytes, including the tool wrapper. `activeWorkOrders` contains pointers, titles capped at 80
characters and optional summaries capped at 60. `delegatedWorkOrders` and
`pendingVerifications` contain `workOrderId` references and optional
`verificationStatus`; resolve them through `activeWorkOrders` or `get_task_status`.
At the minimum size, a delegated pointer may use a zero-based `index` into
`activeWorkOrders`, and `workOrderTargetsTruncated` marks omitted target nodes.
`get_task_status` compact lists default to 12 items and share the 16,000-byte
budget. Each order has flat status fields, including `acceptanceCriteriaCount`,
node/session pointers, and up to 120 characters of result preview. If shortening
the previews is not enough, `truncated` reports that the list is a prefix of
`totalCount` matches. Query by `roomId` and `workOrderId` for unchanged full detail.

The directory omits model inventories and non-Git folders first and flags
discovery and history omissions. A host card with `workspacesFromHostId` shares
the exact same compact Git workspace inventory as the referenced card. Very
large MCP inventories collapse to authentication counts plus the WorkIQ status.
Under heavier pressure, the directory compacts secondary telemetry and caps
work-order pointers, preserving human decisions, verification, and running
orders first, then `queued_blocked` and other orders. `activeWorkOrdersTruncated`
and `activeWorkOrdersTotalCount` indicate when to use `get_task_status` for the
full ledger. Only irreducible routing metadata for all accessible hosts can
return HTTP 413 `DIRECTORY_BUDGET_EXCEEDED`.
Legacy `?view=ledger` / `compact=1` remain budgeted index aliases, not the Web ledger.

The independent Member/Owner-authenticated Web ledger is
`GET /api/super-master/work-orders?limit=50&offset=0&status=all`.
It returns `{ generatedAt, counts, workOrders, total, limit, offset, hasMore, snapshotKey }`, with no AI
byte budget or history eviction. `limit` is 1..100 (default 50); `offset` is a
nonnegative integer. Filtering occurs before pagination: `active` selects
nonterminal execution excluding pending verification, `pending_verification`
includes pending/preparing/verifying phases, and `terminal` excludes those phases.
ACL filtering precedes totals and pages; verifier sessions are excluded.
Results sort by descending `updatedAt`, then ascending `workOrderId` for ties.
Summaries retain delivery/error evidence, execution/target metadata,
verification state and timestamps, but never full prompts.
Storage failures return explicit HTTP 503 rather than partial-success pages.

On Azure, each order update atomically advances its room's ledger revision and
changes its indexed RowKey. A page checks current ACLs and room revisions before
using a materialized view. The Table manifest allows an offset to seek directly
to at most two compressed 100-order blocks in the existing Blob container. A
changed view is rebuilt from the room checkpoint and primary-key deltas, preserving
exact counts and cross-order decisions. A missing or corrupt checkpoint or an
incomplete delta index requires one canonical range traversal before publishing
a replacement; no partial view is served. If a recent failure becomes stale
without a write, the view expires at that transition. Its epoch milliseconds use Azure Table's
[explicit `Edm.Int64` encoding](https://learn.microsoft.com/en-us/rest/api/storageservices/payload-format-for-table-service-operations#property-types-in-a-json-feed)
to retain the exact cutoff without exceeding an untyped `Edm.Int32`.

The Web ledger and task badge load up to 100 orders per page and replace the
visible ledger only after every page succeeds. `snapshotKey` identifies the
ordered, ACL- and query-filtered list of work-order identities, not their field
values. If that list changes between pages, the browser restarts from offset
zero up to twice. A failed refresh preserves the old ledger and shows an error.
While historical cleanup is pending, live events still update local order
state, but the ledger defers fetching until the request settles. Cleanup
uses a 45-second request timeout and reuses its request key when the outcome
is unknown. The API keeps ordered per-record checks and writes, then sends
bounded realtime notifications for saved records, including partial batches.
Policy and node configuration remain independently loaded on demand, so a failed
AI directory or policy fetch cannot freeze the task ledger.
The Web ledger shows refresh failures, reconciles realtime updates by timestamp,
and catches up on foreground return (five-second debounce) and realtime reconnect.

Message history still uses exclusive `before`/`after` message IDs. Azure stores
forward and reverse covering RowKey indexes and a point-lookup cursor in the
existing message table. An indexed page reads at most `limit + 1` ordering rows,
without per-message Table lookups for the body. Oversize bodies still use the
existing Blob container. Legacy timestamp and `once_` rows are backfilled in
transactional, resumable batches on first use; pre-sequence history remains
before sequenced messages. Where sequence and timestamp tie, both stores break
the tie by ordinal message ID.

The Decision Inbox adds `bucket=needs_decision|in_flight|completed_digest` and
ACL-visible, pre-filter `counts`. Internal verifier threads and every record marked
`recoveredFromSession: true` are excluded from the ledger and badges. Superseded failures move to the digest with
`supersededByWorkOrderId` / `autoArchivedReason: 'superseded'`, including historical
failures covered by a visible, confirmed merge of the same repository and PR.
Failures older than
24 hours without escalation metadata become expired history. Only unresolved
human boundaries, explicit approvals, two-rejection circuit breakers and recent
Super Master failures create decision badges.

Deferred Chief action handoffs from a voice front desk appear only in the global
Decision Inbox, not as inline approvals in the source chat. An open drawer and
its badge refresh in real time, with polling as a fallback. Approval dispatches
to Chief, rejection does not dispatch, and failed dispatch stays retryable in the
Inbox without waking the source turn.

Each decision includes `decisionBrief`: `decisionKind`, `badgeLabel`,
`whatHappened`, `whyNeedYou`, `whatToDo`, and `recommendedAction`.
Cards show these three plain-language statements with contextual buttons;
technical evidence stays in folded, sectioned text. Retry/recheck prepares a
lineage-preserving Super Master draft, never sends automatically or asks for
credentials. Mobile tabs remain outside the independently scrolling card list.
`POST /api/super-master/work-orders/bulk-resolve` accepts
`{ scope: 'stale' | 'ids' | 'needs_decision', idempotencyKey, workOrderIds?, note? }`.
`stale` only cleans up eligible history. The `needs_decision` tab lets a member
select the current list or close the next batch; after confirmation it sends at
most 100 exact IDs, including stopped circuit-breaker escalations but excluding
active work and pending approvals. Both operations are idempotent and audited,
enforce member and execution-node ACLs, and never claim verification.

The orchestrator prompt prioritizes toolchain/push readiness and same-repository
delivery history over idleness. For user-repairable node gaps it calls for healthy
node rerouting plus parallel user-space recovery, after checking persisted history
for at most one automatic attempt per node/defect in 24 hours. This is a prompt
contract, not a new server-side scheduler or rate limiter; existing approval,
credential and escalation gates still apply.

### Super Master handover and phase rollover

Primary Super Master sessions persist per-host `hostWatermarks`, a
`lastSuperMasterHostId`, and optional `previousSessionId` / `handoverSummary`.
Cold switches and returning hosts receive a deterministic
`[Super Master Handover Context]` prompt prefix: unanswered user instructions,
active/pending-acceptance task references and recent blind-spot messages.
It is bounded to 6,000 UTF-8 bytes, including any handover note. Long entries are
truncated; the full session history and paginated work-order ledger remain
authoritative. After durable delivery or a successful assistant reply advances
the host cursor, consecutive turns do not repeat the prefix.

Host switches remove the old session's pending queue entries and send existing
`turn.cancel` signals; retired replies cannot complete a new host's turn. Offline
or explicitly unhealthy hosts fail over to an accessible, healthy online
`copilot-cli` node, preferring idle/low-load nodes and excluding explicit SDK or
readonly capability failures. A PubSub outage alone does not move a healthy
polling host. If none are available, the instruction remains stored/queued and
the chat explains recovery. Cancellation is best effort: an unreachable host
cannot acknowledge cancellation or undo side effects already performed. Review
task state before repeating an unfinished instruction. No adapter upgrade is
required; existing DSH and Copilot cancellation/turn protocols are unchanged.

`POST /api/super-master/session/rollover` accepts `{ "sessionId": "..." }` using the
owning member's cookie. It returns `{ session, previousSession, notice }`, or
409 while this session has running or queued work. Open a new phase from settings
or from the latest context divider when it shows native Copilot compaction; the
composer draft follows, and the settings history selector reopens archived phases.
Message count never rolls a phase over. The old row retains `archivedAt` / `nextSessionId`;
the new row inherits configuration but starts with fresh native history and a
bounded snapshot of up to eight recent rounds plus pending tasks/instructions.
Retries resume the same durable rollover intent instead of creating duplicates.
Archived sessions are not reused as the primary entry. Late sends to an archived
phase return a conflict rather than silently replaying the instruction. The
separate `/api/super-master/session/compact` action keeps the same phase and only
rebuilds runner context. Copilot SDK compaction stays within the phase and leaves
one stats-only divider per turn with a verified native context. DSH does not emit
those SDK events and still uses its existing checkpoint fallback. Interrupted-turn
recovery and the two-stage same-host phase handover still apply.
Session leases serialize sends, switches, reply persistence and
rollover. The rollover uses a bounded history page and a
durable intent rather than copying the transcript into the successor ([Azure Table
design](https://learn.microsoft.com/en-us/azure/storage/tables/table-storage-design-patterns),
[Temporal Continue-As-New](https://docs.temporal.io/workflow-execution/continue-as-new),
verified 2026-12-15; revisit if the message index or phase identity changes).

When a primary Super Master session becomes stranded by stuck active/outbox
turns or repeated native-context failures, `POST /api/super-master/session/reset`
accepts `{ "sessionId": "...", "carryQueue": true }` (default `true`) from the
owning member. Under the session lease it reserves a durable rollover intent,
cancels and clears old pending/active/outbox turns on retired hosts, archives
the stuck session with `archivedAt` / `nextSessionId` so late host replies are
fenced, opens a fresh successor session with `handoverSummary`, and migrates
unsent `queuedTurns` (preserving attachments while stripping stale old-session
recovery metadata) before immediately draining the new session queue. Work-order
follow-ups, lead triage, and verification automatically follow `nextSessionId`
to the successor.

## Documentation

- **[Setup by Agent (`SETUP_BY_AGENT.md`)](SETUP_BY_AGENT.md)** — Deterministic, non-interactive Azure deployment & `copilot-worker` pairing guide designed for both AI Agents and developers.
- **[Deployment & Customization Guide (`docs/deployment.md`)](docs/deployment.md)** — Generic Azure deployment (Bicep / `azd` / CLI), RBAC & Managed Identity notes, Free Tier cost boundaries, and optional personal customizations (custom domains, multi-member `HUB_MEMBERS_JSON`, Blob reverse proxy).
- **[Agent Onboarding Runbook (`docs/agent-onboarding.md`)](docs/agent-onboarding.md)** — Detailed host-side onboarding for `copilot-worker` and `dsh-plugin`.
- **[Security Policy (`SECURITY.md`)](SECURITY.md)** — Security model, token hygiene, and vulnerability reporting.

## License

[MIT](LICENSE)

# GitHub authentication cloud contract

verified_at: 2026-12-16

recheck_trigger: GitHub device-flow, host profile isolation, or Azure Tables concurrency changes.  
related_assets: `src/lib/githubAuth.js`, `src/lib/githubOperations.js`, `test/github-auth.test.js`.

## Verified benchmarks and gap

- [GitHub CLI environment](https://cli.github.com/manual/gh_help_environment):
  isolated `GH_CONFIG_DIR` is required on hosts; environment tokens can override stored credentials.
- [GitHub device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow):
  only the user-facing `user_code` may reach the owner UI, never `device_code`.
- [RFC 8628 §3](https://www.rfc-editor.org/rfc/rfc8628.html#section-3) separates the
  public client identifier from the user approval and host-side token exchange.
- [Azure entity-group transactions](https://learn.microsoft.com/en-us/rest/api/storageservices/performing-entity-group-transactions):
  profile slots and operation records share one partition with ETag-conditional transactions.
- [GitHub authenticated user](https://docs.github.com/en/rest/users/users#get-the-authenticated-user)
  supplies host-verified identity; [Azure Update Entity](https://learn.microsoft.com/en-us/rest/api/storageservices/update-entity2)
  uses `If-Match` to keep additive config edits from overwriting an existing rule.

Existing Azure auth is the authorization baseline. GitHub additionally needs owner wildcard
bindings, session-scoped auth-required notifications, and immediately terminal cancellation.

## Adopted executable guardrails

- Owner-only config/bindings/login/action/cancel/poll; host tokens must match route hosts.
  Sessions must belong to the current owner and exact host; disabled nodes fail closed.
- Bindings accept `owner/repo` or a full GitHub repository address (HTTPS, `git@github.com:owner/repo`, or `ssh://git@github.com/owner/repo`, with optional `.git` or trailing slash). They store lowercase `owner/repo`; exact matches win over shorthand `owner/*`. `default`/`native` are reserved. Do not paste credentials, issue/branch links, queries, or fragments.

  Address forms verified 2026-12-17 against [GitHub remote repositories](https://docs.github.com/en/get-started/git-basics/about-remote-repositories), [Git transport syntax](https://git-scm.com/book/en/v2/Git-on-the-Server-The-Protocols), and [Azure Repos cloning](https://learn.microsoft.com/en-us/azure/devops/repos/git/clone?view=azure-devops). Recheck the Web/API parity tests if a provider or transport is added. Projects, rooms and Azure bindings retain their existing Azure DevOps support; GitHub-only bindings and capability packs do not accept other providers.
- After GitHub.com login, owner settings offer one-click personal bindings from the online host's
  authenticated profile inventory. `POST /api/github-auth/hosts/{hostId}/personal-binding`
  accepts `{repo,profileId}` only if `repo` is the case-insensitive `<login>/*` and the target
  host has a single authenticated profile for that login. This inserts a guarded `{profileId,personal:true}`
  wildcard without replacing an explicit rule, changing the OAuth Client ID, or exceeding 64 bindings.
  Login alone does not write bindings. Guarded rules are kept out of the legacy storage map so
  older API versions cannot interpret them as unconditional bindings after a rollback.
  Organizations and cross-account overrides still require manual rules.
- In **GitHub 多账号治理**, save the public Client ID from a GitHub OAuth App with Device
  Flow enabled. `PUT /api/github-auth/oauth-client` accepts `{oauthClientId}` (empty
  clears the saved value). The owner config takes precedence over the Hub
  `HUB_GITHUB_OAUTH_CLIENT_ID`; clearing it reveals that fallback if configured. GitHub token
  prefixes and legacy 40-hex secrets are rejected. A binding update preserves the
  setting unless its request explicitly includes `oauthClientId`. Azure uses ETags
  so concurrent edits to different fields cannot overwrite each other. Invalid IDs
  already in storage are ignored so the fallback and settings repair remain available.
- Inventory is allowlisted, at most 16 profiles, GitHub.com only. Both adapters share the isolated
  profile lifecycle recorder. It atomically rewrites `auth-events.jsonl` beside the profile with a
  `0o600` create mode, rejecting links and keeping at most 100 records / 64 KiB. It never writes
  diagnostics for the native/default config. Initial probes and status/reason changes are recorded;
  unchanged probes do not write. The recorder emits typed metadata, never raw subprocess output,
  OAuth responses, credentials, or device codes. Token markers are the type and first eight hex
  digits of SHA-256, when a file-backed credential can be identified. A 401 identifies the rejected
  credential, not whether GitHub evicted it, revoked it, or rejected it for another reason.
- Managed OAuth profiles retain local file and login-bound token digests, including the previous
  values for interrupted writes. Reformatting `hosts.yml` from JSON to gh YAML with the same active
  `github.com` credential preserves proactive and 401-triggered renewal. For older states without
  token digests, the current credential must reproduce the original managed JSON file digest.
  A replaced, missing, or ambiguous credential disables managed renewal without overwriting the
  profile. `oauth_state_detached` records the skip separately from probe status and includes at
  most redacted markers for the active credential, never state digests or expiry from the detached state.
- Owner-only `GET /api/github-auth/config` correlates hosts by `machineGroupId` and includes up to
  ten recent events per profile (oldest first), latest transition and reason, expiry and refresh
  timestamps, and counters. Counters reflect the retained host ring, not an all-time metric:
  refresh success/failure/reuse count recorded refresh attempts and lock reuse, and consecutive failures count
  recorded failures since recovery, not repeated identical probes. A shared same-machine ring can
  appear on multiple hosts; attribute entries by event `hostId` when available. Timelines may be
  shortened under the host record storage budget before trimming profile inventory. Older adapters
  omit these fields. The global directory projects scalar profile summaries only, with no timeline.
- Login commands carry `{hostId,operationId,profileId,expiresAt,sessionId?,repo?,clientId?}`.
  Only a host advertising `supportsRemoteClientId: true` receives the validated public ID, never
  a browser-supplied ID. Without a dispatched ID the host may use its own local setting. Actions add
  `action: refresh|logout`. Operations expire after ten minutes; late/replayed terminal updates fail.
- `GET /api/github-auth/config` keeps `hosts` and adds `machineGroups` with member agents,
  `representativeHostId`, `loginHostId`, and per-profile `authorized`, `refreshing`, `auth_required`,
  or `partial_mismatch` status. `POST /api/github-auth/machines/{machineGroupId}/login` and
  `/action` share the existing per-host endpoints' payload, except session hints must use a
  host route. Machine-scoped requests (including calls through a member host) choose one
  eligible online representative, favoring healthy/idle agents, then Copilot and newer versions.
  The existing Azure Table transaction claims both the machine/profile and representative's
  host/profile slots. Concurrent operations return `409 profile_busy`; only the owning member
  can see the existing operation ID. Unknown PubSub delivery returns `503 dispatch_failed`
  with an `activeOperation` reference: keep the slot and accept late host status or an owner
  cancellation rather than starting another operation. Definitive rejection releases the slot.
  Group cancellation remains terminal to the caller, but `awaitingHostCompletion` in its
  response distinguishes delivery from release: the slot stays held until the host acknowledges
  completion or the original deadline.
  Legacy callers still poll by operation ID and can cancel through their original host route;
  sessions remain bound to the requesting host. No machine ID means the original per-host path.
- After a representative completes, the Hub sends `github.auth_probe` to online siblings. Both
  adapters handle this as an authenticated, read-only named-profile probe (no OAuth exchange,
  logout, or device flow). Older adapters ignore the event and converge on their existing
  profile watcher/heartbeat. Sibling probes report independently; the Hub does not copy the
  representative's inventory onto siblings.
- `oauthSlotSummary` estimates distinct authorized machines per public OAuth Client ID, counts
  unattributed machines separately, and warns from eight. Attributed, retained `login_succeeded`
  events supply `lastLoginCompletedAt` and the two most recent distinct source machines.
  The UI cautions before or during cross-machine login when the other login is more than
  60 seconds and at most 24 hours old. This is advisory: [GitHub's actual limit and eviction order](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)
  are per user/app/scope, and the Hub cannot see GitHub's token inventory or prove token use.
  Public Client IDs are allowlisted; no raw credential, device secret, or full token digest is
  collected. Unknown legacy/local credentials are not attributed to the currently configured app.
- Only owner polling exposes `code_ready` with `https://github.com/login/device` and `ABCD-1234`
  shaped codes. Login success requires matching authenticated profile metadata and a valid login.
- Host status requests require `{sessionId,profileId,repo,status}` (`authenticated|auth_required|error`).
  An optional boolean `probeTimedOut: true` denotes an inconclusive check and is emitted as `error`,
  never as a login requirement. Timeouts do not clear a known login from heartbeat inventory or
  make a failed readiness probe eligible for GitHub writes.
  They emit `github.auth_status` to that session, with the same fields plus `hostId` in payload
  and host/session envelope metadata. Up to 16 safe envelopes persist in `session.githubAuthStatuses`,
  returned by the existing messages-polling API for HTTP fallback. No codes or credentials are broadcast.
  Bound-session operation success replaces that snapshot and the dedup fingerprint, so the next
  reversal is delivered even within the dedup window. Authenticated `login` is validated;
  `ts` increases strictly per host/profile/repo even if the clock rolls back.
  Background authentication clears guidance without rewriting an interactive success confirmation.
  Chat reconciles idle guidance against the matching host/profile's own `checkedAt`: recent
  authenticated evidence clears it, and newer `auth_required` evidence replaces an inconclusive
  error. Chat refresh probes the profile through `action: refresh` without a session binding and
  reloads inventory; offline or busy hosts fall back to inventory without interrupting login.
  Chat dismissal is scoped to the current session, host and profile; newer probe events do not
  reopen a dismissed card unless confirmed authentication is followed by a real login requirement.
  A Super Master assistant without a workspace or project repository does not inherit the host's first workspace.
  Operations without `sessionId` update heartbeat only; clients still need heartbeat freshness guards.
- Status dedup is persisted by host/session/profile/repo and compares the last status, safe login and timeout flag.
  Identical evidence is suppressed for 60s after delivery or while its 10s lease is active;
  changed evidence replaces the lease. A superseded lease cannot write a snapshot or start a broadcast.
  A bound operation captures the status revision when it transitions to success; retries cannot
  replace newer evidence. Failed delivery releases only the current lease for retries and keeps
  the revision. Newer login guidance replaces an active chat poll without changing its terminal
  operation result or cancelling the host operation.
  Profile metadata updates use ETags and never reset host liveness, models, or active turns.
  Update route/token/record bind omitted body IDs; supplied IDs must match. Host failure states
  `login_failed`, `cli_unavailable`, `cli_upgrade_required`, `auth_required` normalize to `failed` with allowlisted errors.
- Part 1 wire states `awaiting_device_login` and `timeout` normalize to `code_ready` and
  `timed_out`. Browser and cloud accept the same 1–48 character named-profile contract.
- Success is immutable with a durable pending-projection marker. A bound success commits its
  session snapshot before patching inventory and rechecks the lease before the inventory write.
  Host success retries and owner polls can repair an expired lease on the same revision.
  Newer evidence retires a superseded projection and frees its profile slot without changing the
  operation result. Browser cancellation retains its retry path when transport fails, even after
  polling terminal `cancelled`. Switching
  chats stops tracking cancellation of a busy profile in the previous chat without undoing
  cancellation already sent to the host.
  Cancelling an original `profile_busy` operation uses the same polling and stops at expiry.
- `turn.start` resolves the current session owner's binding using host workspace Git metadata or
  same-owner project provenance, never browser-supplied context. It projects only
  `payload.githubContext:{profileId,repo}` and `payload.githubBindings:{[repo]:profileId}` (strings),
  not unrelated owner bindings. A personal wildcard requires GitHub.com repo provenance and a
  unique matching authenticated identity on the dispatch host; an identically named profile logged
  into a different account does not qualify. Its snapshot adds `githubContext.personal:true`.
  Delegated verifier turns use the active work order's pinned GitHub.com repo rather than an
  unrelated checkout, and apply the same dispatch-host identity check with or without a checkout.
  Direct and durable dispatch share a snapshot; resumed tasks lose context rather than silently
  switching accounts if the binding or its identity guard has changed.

Rejected: cloud OAuth/CLI execution, credential storage, command-claim routes, and process-only
dedup. The Hub distributes only the public identifier; the host performs OAuth and stores
the resulting credential. Legacy adapters that only advertise local configuration keep using it.
Browser negotiation is receive-only; old JWT grants expire within one hour. `POST pubsub/command`
accepts `{hostId,sessionId,type,turnId?,payload}` for only `mcp.list`, `mcp.reconnect`, `turn.cancel`,
`turn.approval_decision`, `turn.question_answer`, `file.fetch`; returns `202 {ok:true}` or non-2xx
(delivery failure 503), always no-store. Shared session/host/room ACLs and enabled checks apply;
member/workspace context is server-derived. OAuth start/relay and MCP toggle reuse their existing HTTP
routes with the same target checks and verified dispatch; all auth-protocol injection is rejected.

# Scoped Copilot compute routing (Phase 1)

This is opt-in. Existing single-chat, Super Master, ACP/CLI, and DSH turns keep their existing model and reasoning behavior. DSH does not have Copilot SDK account selection; a three-axis request to DSH (or to an older Copilot worker) is rejected rather than run without its constraints. Phase 1 adds the API and host foundation, not a public account picker or cross-host account failover.

On an SDK worker, the operator can set `COPILOT_WORKER_COMPUTE_PROFILES_JSON` to an ordered array of granted profiles, for example:

```json
[
  {
    "id": "engineering",
    "login": "example-engineer",
    "maxMultiplier": 1,
    "maxReasoningEffort": "high",
    "grants": [
      {
        "memberId": "member-1",
        "workspace": "/srv/hub/workspaces/api",
        "repo": "example/api",
        "allowAttachments": false,
        "allowSuperMaster": true
      }
    ]
  }
]
```

Use the canonical absolute workspace path, the exact locally verified GitHub repository (or explicit `null` for a non-Git workspace), and the Hub member ID. A grant authorizes sending turn data from that scope to that Copilot account. Opt in separately to attachments and Super Master context, including Ask. Set `maxMultiplier` to the approved premium-request multiplier, not a dollar estimate. Accounts must already be signed in to the local Copilot runtime and uniquely discoverable as GitHub OAuth users with a session credential. No tokens or selectors belong in this configuration, the Hub, or child-process environment variables. A tokenless, ambiguous, or unsupported account is unavailable.

Send `computeSelection: { account, model, reasoningEffort }` on a user turn or a Super Master Ask request. All three axes accept `auto`; omitted axes inherit their own chat preferences or default to `auto`. A turn's top-level `account` or a stored `chatPreferences.account` (`automatic` or `pinned`, with the same revision protocol as `model`) also opts into scoped routing. Explicit locks are never relaxed. Super Master uses its existing classifier for the applicable reasoning floor. An eligible account is chosen in configured order; within that account Auto Model prefers a lower attested multiplier, and Auto Reasoning uses a permitted model default or an allowed effort at or above the floor.

With scoped routing active, an omitted or `null` axis inherits the saved setting or uses its default. Legacy `adaptive` and `model-default` effort overrides unlock only Reasoning. A Super Master reset that carries its queue preserves saved compute choices and keeps rejected drafts parked while eligible drafts run. Editing a rejected draft's prompt can retry a valid saved selection. To change or replace an invalid selection, remove the draft and enqueue a replacement.

The worker refreshes model and policy evidence about every ten minutes and quota about every 90 seconds, with a single background flight and refresh on sign-in or a structured compute failure. Missing evidence is `null` (unknown); fallback display models, disabled models and unknown prices do not grant eligibility. A typed 401, 402 or 429 can cause one retry on another granted account only when Account is Auto and no output or tool activity was observed. MCP authentication is separate. A running turn cannot be steered across compute scopes, and existing external or native sessions cannot be rebound to a different account or credential generation. A native context requires a checkpoint before changing its compute binding. Built-in GitHub MCP is not available in scoped compute sessions: the session credential is for compute, not repository-tool authentication.

The composer quota indicator still reports the host's default Copilot account. Scoped quota evidence is used locally for routing and is not published to that indicator.

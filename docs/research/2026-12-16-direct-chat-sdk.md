# Direct-chat SDK and host environment contract

verified_at: 2026-12-16
recheck_trigger: Copilot SDK user-input/hook contracts, adapter tool event names, or child environment handling changes
related_assets: `adapters/copilot-worker/test/turn-lease.test.mjs`, `adapters/copilot-worker/test/direct-chat.test.mjs`

- [Copilot SDK 1.0.34](https://registry.npmjs.org/@github/copilot-sdk/-/copilot-sdk-1.0.34.tgz): the installed `dist/types.d.ts` and README confirm `onUserInputRequest` uses `question`, `choices` and `allowFreeform`, and returns `answer` and `wasFreeform`. Keep replies separate from SDK Assisted Permissions attribution; a chat answer is not tool approval. The CLI `--no-ask-user` and ACP fallback do not implement this SDK callback.
- [GitHub CLI environment](https://cli.github.com/manual/gh_help_environment): token variables take precedence over stored credentials. Retain the expected-login check; condense config-path instructions only when the worker actually supplies the scoped child environment.
- [Azure CLI accounts](https://learn.microsoft.com/en-us/cli/azure/account#az-account-show) and local `az account show --help`: configuration-directory isolation does not target a subscription. Keep the explicit subscription and tenant constraints.

The adapter tests enforce that user wait resets idle time without disabling the hard cap, answers are turn-scoped, DSH keeps its full per-turn prompts, and pure/read-only tool replies do not traverse the workspace, including in rooms and work orders. An explicit local Markdown link still uses the existing per-file authorization. For possible writes, one post-turn scan uses the runner start time rather than taking an eager snapshot or starting a baseline after buffered tool events. It allows a 10 ms overlap for [coarse Linux inode timestamps](https://docs.kernel.org/filesystems/multigrain-ts.html); tests simulate that boundary and still exclude older outputs.

Turn prompt Git profile discovery caches only the repository identity for 60 seconds, regardless of push transport. Host push-readiness inspection does not use this identity-only cache and still rechecks the effective SSH push target.

No rolling `systemPrompt` changes or session-global answer callbacks. Unattended, hidden, and isolated no-tools turns do not register the Copilot question callback. The readonly SDK hook permits exactly `ask_user` when the current turn has a human question handler. Native shell/write/custom-tool permissions and hook requests from an MCP server remain subject to the existing policy; a chat answer never approves those operations. DSH `tool/result` may omit the name, so deliverable scanning correlates lifecycle events by per-turn call ID. Unmatched anonymous events still trigger the conservative scan.

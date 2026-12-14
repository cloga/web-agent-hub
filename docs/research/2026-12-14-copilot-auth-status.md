# Copilot Worker authentication status

- verified_at: 2026-12-14
- recheck_trigger: Copilot CLI supplies a documented secure-storage-only login policy or #67 exposes an approved source-bound retry contract.
- related_assets: `api/src/functions/copilotAuthStatus.js`, `adapters/copilot-worker/src/copilotAuthStatus.mjs`, #70.

- [CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference#copilot-login-options) and installed 1.0.124-3 `copilot login --help` (temporary home): device-code login can fall back to writing a plaintext token when secure storage is unavailable or fails. Neither login nor environment help exposes a fail-closed storage option.
- [Copilot SDK 1.0.34](https://github.com/github/copilot-sdk/blob/v1.0.34/nodejs/src/client.ts) uses `auth.getStatus`. Its public type contains `isAuthenticated` plus optional `authType`, `host`, `login`, and `statusMessage`; status is not a request against model entitlement or the original scoped source.
- [RFC 8628 §5.4](https://www.rfc-editor.org/rfc/rfc8628.html#section-5.4) treats remote device-code phishing as a separate user-intent risk. Do not build an alternative OAuth client, relay codes, or assume a successful CLI exit is recovery.

The Owner management card performs only a fresh SDK status RPC with the Worker's default SDK execution configuration and workspace root. It must not load/install a missing SDK, infer, run a prompt, or inspect a credential file. Treat alternate auth sources separately and never claim recovery based on this host-level check.

The Hub uses a separate durable operation partition, single claim, short expiry and allowlisted terminal results. Dispatch requires current Owner and Copilot capability; claim/result bind the Worker start time and current node revision. Both acknowledgments require a server-side Azure Table timestamp before expiry and eligibility checked after reading the committed row. After eligibility is checked, the execution grant conditionally confirms the still-pending claim on the same row as cancellation. Completed results expire and are revoked if the Owner polls while the Worker is offline. Each heartbeat must advertise status support again. Nothing can initiate login, emit identity or credentials, or retry a task. Source-bound verification and retry remain pending #67; remote sign-in requires an upstream secure-only contract.

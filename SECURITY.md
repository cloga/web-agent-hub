# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, exposed credentials, or auth bypasses.

Instead, report vulnerabilities privately via GitHub Security Advisories (**Security → Advisories → Report a vulnerability**) on this repository. Include:

- Affected component (`api/`, `web/`, `adapters/copilot-worker/`, `adapters/dsh-plugin/`, or `infra/`)
- Minimal reproduction steps or proof-of-concept
- Potential impact and any suggested mitigation

## Security Architecture & Guardrails

- **Outbound-only host adapters**: Local machines running `copilot-worker` or `dsh-plugin` never open inbound listening ports; they connect outbound over HTTPS + WSS to Azure Static Web Apps and Azure Web PubSub.
- **Hub-only merge commands**: The API sends `work_order.merge_pr` to the authenticated `host:<id>` Web PubSub user, not the host group. Both adapters share a bridge that rejects the command unless Azure marks its frame as `from: "server"`.
- **No plaintext token storage**: Dynamically registered host tokens and one-time host pairing codes are stored as `sha256` digests in Azure Table Storage and compared using constant-time equality.
- **Single-use pairing codes & QR invites**: Both user Passkey QR invites and host pairing codes expire automatically (default 10 minutes) and are consumed atomically using Azure Table Storage ETag optimistic concurrency.
- **Strict frontend CSP**: `web/` enforces zero `innerHTML`, zero inline scripts/styles, and `frame-ancestors 'none'` via `web/staticwebapp.config.json`.
- **Owner-only Copilot worker default**: `COPILOT_WORKER_OWNER_ONLY=1` is enabled by default so non-owner members cannot invoke local Copilot CLI sessions unless explicitly permitted.
- **Secret hygiene**: Never commit `.env`, `.env.copilot-worker`, `local.settings.json`, connection strings, or host tokens. Rotate compromised host tokens immediately via the Admin panel or `POST /api/agents/manage/{agentId}/rotate-token`.

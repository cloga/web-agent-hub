# Device capability contract

## Checklist for a new kind or action

- [ ] Add each `(kind, action)` to `DEVICE_KIND_CAPABILITIES` in `api/src/lib/deviceCapabilities.js`, the sole registry. A new kind also needs an adapter, command entry point and guard coverage. Heartbeats declare only actually implemented `supportedCommands`; a registry entry is not evidence of hardware support.
- [ ] In the Hub verify kind, current support, role, session and device ACLs. Allowlist fields, types and ranges. Enforce safety limits (including battery, watchdog and emergency stop where applicable) at dispatch and execution. Test rejection and success. Persist the trace below.
- [ ] Expose `list_devices` and `device_command` via `adapters/shared/bridge/device-command.mjs` or a purpose-specific shared tool via `device-tools.mjs`. Check `DEVICE_SENSORY_TOOL_NAMES`, `SUPER_MASTER_HUB_ORCHESTRATION_TOOLS` and Copilot `INCLUDE_FILES`. Test DSH Plugin and Copilot Worker in ordinary and voice sessions with the same permissions and safety rules; never add a voice-only or Web-only shortcut.
- [ ] Log structured receipt and completion events with timestamp, `commandId`, action, outcome and safe failure code. Cover async and rejected execution. Never log raw payloads, identities, credentials, URLs, media or exception text. Queue structured `commandResults` for heartbeat delivery until acknowledged.
- [ ] Web must poll by ID, check device, action and command ID, and show the actual outcome. Distinguish offline, low battery, unreachable chassis, denial, expiry and timeout. A missing or mismatched receipt is unconfirmed, not success. Do not automatically repeat motion.

## Durable trace and receipt

`POST /api/devices/{deviceId}/command` returns `command.commandId` on acceptance, not proof of execution. Persist a bounded ledger entry per command, independent of the pending queue:

| Fields | Meaning |
| --- | --- |
| `deviceId`, `commandId`, `action` | Correlation key and requested operation |
| `requestedBy`, `payloadSummary` | Pseudonymous caller and allowlisted non-sensitive values only |
| `createdAt`, `deliveredAt`, `completedAt` | ISO timestamps; null until observed |
| `status` | `pending` → `in_progress` → `completed`; `expired` for stale or superseded work |
| `ok`, `errorCode`, `error`, `data` | Null outcome until completion; boolean thereafter, safe failure code/message and filtered result fields |

`GET /api/devices/{deviceId}/commands/{commandId}` requires authorized device/session access. On HTTP 200, envelope `ok` means **lookup** succeeded. Read `status`, `trace` and, on completion, `result.ok` (execution). Report HTTP errors separately. Save redacted evidence promptly: the trace window is bounded (30 minutes, last 24 per device).

The Rover V2 cockpit delegates dispatch/receipt correlation and its five recent traces to `web/rover-command.js`, loaded before `rover-workspace.js`. Telemetry updates controls and trace nodes in place; emergency stop bypasses the command busy state. LED chips use native PWM 0/85/170/255 and reflect only confirmed receipts or completed traces. OLED accepts line 0–3 and up to 24 characters via the Web and shared `device_command` tool; owner/session and voice-attestation gates apply. Durable traces retain the OLED line number, not display text.

For host-issued `drive`, `set_led` and `set_oled`, each registry retry rechecks the session binding, required voice proof and reachability. The minimum battery check applies only to driving. Keyboard shortcuts target the only mounted non-embedded cockpit or the one selected by pointer or focus; switching cockpits stops the previous hold. The browser renews a 500 ms hold pulse every 250 ms with at most one drive request in flight. Release and emergency stop never wait for that request. Unlike timed taps, a hold pulse cannot renew locally: if browser contact is lost, the adapter requests stop at the end of the last pulse.

### Rover drive via `device_command`

Use `payload.direction` (`forward`/`backward` at ±0.22 m/s, `left`/`right` at ±1 rad/s) or numeric `velocity` with optional `angularVelocity` (positive turns left). Explicit speeds override presets. The tool defaults to 1000 ms; omit `watchdogTimeoutMs` even for longer drives. It guards each local slice (50–500 ms, default 500), not the total duration. Voice/readonly limits remain ±0.25 m/s, ±1.2 rad/s and 50–1500 ms; ordinary desktop drives allow 50–5000 ms.

For a sequence, use e.g. `{"action":"drive","payload":{"steps":[{"direction":"forward"},{"direction":"left","durationMs":500}]}}`. Supply 1–4 steps totalling at most 6000 ms, without top-level direction or speeds. Timing and battery fields outside `steps` provide defaults. The bridge validates the entire plan, sends only numeric commands to the same device, rechecks battery and authorization per step, and waits the receipt's planned duration (or requested duration) plus 100 ms between steps. Stop cancels pending steps. Check the individual command IDs; an initial ACK does not guarantee subsequent watchdog renewals or physical movement.

## Exceptions

Only management/privacy-only actions or planned actions not implemented by hardware may omit Agent exposure. Record the exact pair, category and written `reason` in `AGENT_EXEMPTIONS` in `scripts/lib/device-capability-guardrails.mjs`. Review in the PR and remove when implemented or exposed. No wildcard, silent gap, Hub validation waiver or advertising planned commands.

## Release evidence (additions and fixes)

1. **Code ready:** run `node scripts/verify-repo-guardrails.mjs` and `npm run verify:fast`. Passing offline tests and merging do not prove deployment.
2. **Deployed:** attach dated deployment probes to the issue or PR: deployed commit, applicable manifest and bundle digests, running adapter version/digest, online heartbeat and observed capabilities. Record probe failures too.
3. **Verified on hardware:** with permission, exercise each changed command safely. Link redacted dispatch, receive/finish logs, heartbeat result, GET response, Web outcome and physical observation by one measured `commandId` per run. Until both evidence sets exist, report “unverified”.

### Example: `mobile_robot` / `rover-device` (illustrative only)

Discover `rover-demo` online with `set_led` in its heartbeat. As an authorized owner, call `device_command` with `{"deviceId":"rover-demo","action":"set_led","payload":{"brightness":32}}`. Match `cmd_demo` in the Hub trace, `rover.command.received`, `rover.command.completed` and `commandResults`. Check `GET /api/devices/rover-demo/commands/cmd_demo` for `completed`, `result.ok: true` and the reported PWM. Compare Web with the actual lamp. Record the deployment probe and real run separately; placeholders are not evidence.

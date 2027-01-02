# Voice context footprint after composite reads

verified_at: 2027-01-02
recheck_trigger: voice prefix, direct tool registration, SDK post-tool hooks, summary fields or spill contract change
related_assets: `adapters/shared/contextFootprint.mjs`, `adapters/shared/voiceToolOutput.mjs`, `adapters/copilot-worker/test/voice-footprint.test.mjs`

## Reproduce

Run `node --test --test-reporter=spec adapters/copilot-worker/test/voice-footprint.test.mjs`.
The deterministic offline fixtures use the [post-composite contract](https://github.com/cloga/web-agent-hub/pull/1619),
the gateway prompt builder and the real direct tool catalog. They exercise both SDK hook shapes, not a live model.
Ten turns per arm per adapter cover the six presets, diagnostics, host load, device listing and session directory.

| Observable bucket | Off chars / estimated tokens | On chars / estimated tokens | Off / on char share |
|---|---:|---:|---:|
| Hub tool schemas | 301770 / 104560 | 301770 / 104560 | 91.78% / 93.54% |
| Tool results | 17771 / 5927 | 11592 / 3866 | 5.40% / 3.59% |
| Fixed instructions | 9010 / 4890 | 9010 / 4890 | 2.74% / 2.79% |
| User input | 245 / 85 | 245 / 85 | 0.07% / 0.08% |
| History metadata | 0 / 0 | 0 / 0 | 0% / 0% |
| Total | 328796 / 115462 | 322617 / 113401 | 100% / 100% |

Both adapters: 10 primary reads per arm, 7 compact results, 9 additional verification-only page reads to recover all 7.
No extra calls are needed for the asserted inline facts. Results shrink 34.77%, but the measured total shrinks just
1.88%. This is not a latency, cost, live tool-selection or model accuracy claim. Schema changes are deferred:
the catalog dominates, but deterministic replay cannot establish selection or refusal parity for rewritten descriptions.

## Contract

- Count UTF-16 characters and sum `ceil(UTF-8 bytes / 3)` per observed part. Shares use inline characters, not raw
  bytes. Count gateway prefixes through the speech delimiter, Hub instructions and policy, direct Hub definitions
  (`name`, `description`, `parameters`) plus the slice tool, and turn-local text results exposed to post-tool hooks.
  `toolOutputRawChars` counts the redacted pre-presentation payload. Native provider instructions, other catalogs,
  chat transcripts, attachment bodies, dynamic host annotations and unexposed SDK history are not estimated.
  History counts only supplied timeline IDs/index metadata. Zero means no observed contribution, not an empty session.
- Keep the [stable prefix and reversible references](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
  and [original evidence](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus).
  No history rewrite, prompt edit, LLM summary, permission decision or new tool. No spill ID or text in footprint records.
- Only `WEB_AGENT_HUB_VOICE_SLIM_TOOL_OUTPUT=1` on the host opts in. On voice/StackChan reads only, factor repeated
  object keys into `columns` and `rows` and leave personal labels and previews in the redacted spill. The cache retains
  original objects. Directory mode only; never message pages. Skip short, failed, non-saving or over-budget candidates.
  `voice_tool_compact` means a transformation was actually used. Disabled/failed spill uses the unchanged output guard.
  Existing [same-turn limits and redaction scope](2027-01-context-slimming-tool-churn.md) apply; the slice tool is not
  archival storage. The upstream ACL and redactor remain authoritative; field filtering is not general PII detection.

## Owner-gated canary

After independent review and exact-head owner approval, verify deployed manifests and both host digests. Leave the flag
unset until separate activation approval. On one approved host per adapter, compare off/on cohorts with the same model
and workload. Within 15 minutes probe a real read, same-turn slice, restricted refusal and numeric-only ledger readback.
Require 100% fact, recovery and refusal parity, no disclosure, TTFT and total P50/P90 at most 5% above baseline and
unplanned slice reads on at most 10% of compact turns. On any breach or missing evidence, unset the flag (or set `0`),
reload the host environment at a safe turn boundary, and verify the next eligible turn reports `off` and baseline output.

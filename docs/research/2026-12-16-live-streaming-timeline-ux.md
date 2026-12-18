# Live streaming timeline UX benchmark — 2026-12-16

**Verified:** 2026-12-17 · **Recheck when:** the relay or persisted history can preserve all text/tool boundaries · **Related assets:** `web/live-stream-timeline.js`, `api/test/chat-rendering.test.js`, `scripts/verify-live-turn-timers.mjs`.

| Reference | What we adopted |
| --- | --- |
| Vercel AI SDK [`UIMessage.parts`](https://ai-sdk.dev/docs/reference/ai-sdk-core/ui-message) | Render typed, ordered message parts instead of reclassifying previous text when tools arrive. |
| [VS Code Copilot Chat tool calls](https://code.visualstudio.com/docs/agents/run/tools) | Group contiguous tool activity in the conversation with expandable detail. |

**Decision:** project `text(epoch) → tool_group → text(epoch)` from the existing `textEpoch`, `archivedText`, `text`, and tool ordinals. Keep each text node in the reply and patch tool disclosures in place. We rejected the top-card archive (it visibly retracts prose), a protocol or storage migration, and a component framework. A reconnect snapshot can recover only its current text and the immediately preceding archived epoch; other unseen prose is not inferred. On a cold reload, tool-only history renders before final content. Native history messages with their own identities remain available for quote/copy.

**Executable guardrails**

1. **Order and identity:** assert two narration-to-tool transitions, unchanged text nodes, increasing vertical bounds and no overflow at 360, 390, and 1280 px in business, tech, and playful.
2. **Retention:** exercise reconnect gaps, steered ordinal offsets, late step updates, and legacy hint echoes. Non-stepped progress uses the last observed prose epoch to break ties at the same tool ordinal. Bound tool rows and signal missing rows without evicting observed narration.
3. **Safety:** use the existing safe Markdown renderer and telemetry decoration; raw HTML and unsafe links stay inert.
4. **Handoff:** the live row and final text survive `turn.done` and delayed history. Saved Markdown controls adopt the final attachment and sender context without moving surrounding prose. Closed live previews stay accessible; only collapsed completed panels become inert. Explicitly opened groups, selections, and reduced-motion preferences survive. A plain reply has no tool group. A runtime budget alert appears once per turn after the timeline parts, not inside a tool group.

**2026-12-18 — interleaved direct chat.** Keep stored sequence and place the
live row after visible history, even if a callback or cross-session message
separates it from its prompt. Use a jump-back reference only across a visible
gap. Prompt ownership for Copy Turn and Native History deduplication remains
separate from display position. Room replies and live rows remain threaded.

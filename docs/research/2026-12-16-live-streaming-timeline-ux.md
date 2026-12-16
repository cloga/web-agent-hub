# Live streaming timeline UX benchmark — 2026-12-16

| Reference | What we adopted |
| --- | --- |
| [Anthropic Claude Messages API](https://platform.claude.com/docs/en/claude_api_primer) | Streaming content arrives in indexed blocks with start, delta, and stop events. Preserve the order of narration and tools instead of regrouping them by type. |
| Vercel AI SDK [`UIMessage.parts`](https://ai-sdk.dev/docs/reference/ai-sdk-core/ui-message) and [AI Elements `ChainOfThought`](https://elements.ai-sdk.dev/components/chain-of-thought) | Separate typed message parts from their presentation. Borrow the compact disclosure and active-step affordance, not React/Radix or any display of private reasoning. |
| [VS Code Copilot Chat tool calls](https://code.visualstudio.com/docs/agents/run/tools) | Group tool activity in the conversation with expandable detail; keep the answer separate and easy to find. |

We rejected a full content-block protocol migration, a rich per-tool component library, and a separate activity pane. They add compatibility, payload, or mobile layout cost without making the turn easier to follow. The existing text epoch remains the boundary; a reset can carry the just-ended narration without adding another event. Older workers fall back to observed text and tool hints; narration missed before reconnect cannot be reconstructed from tool-only history.

**Executable guardrails**

1. **Order:** at 360, 390, and 1280 px the same process card precedes the live bubble and completed reply. Check DOM order and rendered bounds.
2. **Retention:** two tool rounds retain narration and tools in order; old echoes and replayed epochs do not add copies. The expanded list keeps the latest 100 observed rows and signals missing or evicted rows.
3. **Safety:** progress notes may render inline code, emphasis, and safe web links; raw HTML and unsafe link targets never become executable DOM.
4. **Handoff:** `turn.done` keeps the card in place when there are tool steps, a positive tool count, or archived narration. Final answer text alone never creates a completed card, including after reload. The default preview transitions away; explicitly open disclosures, active selections, and reduced-motion preferences are respected.

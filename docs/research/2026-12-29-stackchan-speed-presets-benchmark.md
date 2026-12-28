# StackChan Speed Presets Live Benchmark (`deepseek-flash` vs `doubao-seed-2-2-turbo`)

- verified_at: 2026-12-29
- status: active
- tracks: `#1103`, `#1144`
- related_assets: `adapters/stackchan-gateway/src/speedPresets.mjs`, `adapters/stackchan-gateway/src/e2eTelemetry.mjs`, `adapters/stackchan-gateway/scripts/bench-speed-presets.mjs`, `adapters/dsh-plugin/src/runtime.mjs`
- recheck_trigger: Changing default StackChan voice models, adding per-preset model routing (`deep` -> reasoning pro model), or upgrading DSH / upstream DeepSeek / Volcengine reasoning effort semantics.

---

## 1. Test Environment & Protocol

- **Compute Host**: `home-dell-7400-dsh` (`dsh` adapter `v0.2.136`, Linux, idle `cpuPct: 0%`, `eventLoopLagMs: 21ms`), routed via live Hub `https://ai.cloga.cc`.
- **Measured Matrix (2026-12-29 06:01–06:03 CST, 20 turns, temp session deleted after run)**:
  - **Models**: `deepseek-official/deepseek-flash` vs. `volcengine/doubao-seed-2-2-turbo-261215`.
  - **Presets**:
    - 极速 (`fast`): `executionMode: "no_tools"`, `reasoningEffort: "none"`
    - 均衡 (`balanced`): `executionMode: "readonly"`, `reasoningEffort: "low"`
    - 深入思考 (`deep`): `executionMode: "readonly"`, `reasoningEffort: "high"`
  - **Workloads per cell** (after 1 cold warmup turn per model):
    - `simple_1`, `simple_2`: `[StackChan 语音对话] 请用自然口语 1~2 句话直接回答：为什么天空是蓝色的？`
    - `reasoning_1`: `[StackChan 语音对话] 请用自然口语简洁回答并给出关键步骤：鸡兔同笼共 12 个头、34 只脚，鸡和兔各几只？`
- **Metric Definitions**:
  - **Server TTFT (`reasoningMeta.ttftMs`)**: Model time-to-first-token recorded by DSH on `dell-7400` (excludes Hub submission HTTP RTT).
  - **Client Total (`clientTotalMs`)**: Full wall-clock from `POST /api/sessions/{id}/turns` (including `submitMs` across public Hub ~750–1,800 ms) until persisted assistant terminal message is observed.

---

## 2. Empirical Results

### 2.1 Controlled 2×3 Matrix (2026-12-29 06:01 CST)

| Model | Preset | Simple TTFT (ms) | Reasoning TTFT (ms) | Mean TTFT (ms) | Mean Client Total (ms) | `submitMs` Range | `reasoningChars` | Voice Quality Note |
| --- | --- | --- | ---: | ---: | ---: | --- | ---: | --- |
| `deepseek-official/deepseek-flash` | Warmup (cold) | 489 | — | 489 | 2,521 | 1,125 | 0 | Natural speech |
| `deepseek-official/deepseek-flash` | **极速 (`no_tools+none`)** | 506 / 312 | 345 | **388** | **2,633** | 895–1,501 | 0 | Natural speech, no LaTeX, correct (7鸡5兔) |
| `deepseek-official/deepseek-flash` | **均衡 (`readonly+low`)** | 452 / 428 | 596 | **492** | **2,130** | 784–947 | 0 | Natural speech, no LaTeX, correct |
| `deepseek-official/deepseek-flash` | **深入思考 (`readonly+high`)** | 258 / 490 | 512 | **420** | **2,356** | 772–1,431 | 0 | Same as above; no extra thinking chain |
| `volcengine/doubao-seed-2-2-turbo-261215` | Warmup (cold) | 1,191 | — | 1,191 | 3,644 | 1,384 | 0 | Natural speech |
| `volcengine/doubao-seed-2-2-turbo-261215` | **极速 (`no_tools+none`)** | 1,282 / 806 | 1,072 | **1,053** | **4,717** | 1,131–1,800 | 0 | Correct, emits LaTeX `\(12×2=24\)` |
| `volcengine/doubao-seed-2-2-turbo-261215` | **均衡 (`readonly+low`)** | 2,198 / 993 | 784 | **1,325** | **4,120** | 778–1,845 | 0 | Correct, emits LaTeX |
| `volcengine/doubao-seed-2-2-turbo-261215` | **深入思考 (`readonly+high`)** | 961 / 795 | 771 | **842** | **2,990** | 753–1,298 | 0 | Correct, emits LaTeX; no extra thinking chain |

### 2.2 Baseline Reference Runs (2026-12-28 23:15 CST, `s_174fb8a9d7a37fe1` + Direct Speech Probes)

| Target | Configuration | TTFT / Latency | Total / Note |
| --- | --- | ---: | --- |
| `deepseek-official/deepseek-flash` | `fast (no_tools+none)` / `balanced (readonly+low)` | **381 ms** / **326 ms** | 2,222 ms / 2,193 ms |
| `volcengine/doubao-seed-2-2-turbo-261215` | `fast` (cold) / `balanced` / `deep` (warm) | 1,214 / 1,931 / 681 ms | 3,775 / 3,817 / 2,832 ms |
| `github-copilot/gemini-4-neon` | `fast` (overseas reference) | **9,850 ms** | 11,820 ms (~25× slower TTFT than `deepseek-flash`) |
| Volcengine Realtime ASR 2.0 (`dell-7400` 13 live turns) | Direct LAN WS `seed-asr-realtime-2.0` | **451 ms** (P50) | 551 ms (P90), 0 fallbacks |
| Volcengine Direct TTS (`openspeech.bytedance.com`) | `seed-tts-1.0` 灿灿 / `seed-tts-2.0` Vivi 2.0 | **937 ms** / **1,130 ms** (warm) | 灿灿 cold 1,811 ms (16kHz `ogg_opus`) |
| Azure Direct TTS (`eastus`) | `zh-CN-XiaoxiaoNeural` | **651 ms** (warm) | cold 3,643 ms (16kHz `ogg_opus`) |

---

## 3. Expectation Check & Engineering Findings

1. **Matches expectations — Model hierarchy & voice naturalness**:
   - `deepseek-official/deepseek-flash` consistently delivers **300–500 ms TTFT** (**2.2×–2.7× faster** than `doubao-seed-2-2-turbo` at 800–1,300 ms, and **~25× faster** than overseas `gemini-4-neon`).
   - On arithmetic prompts, `deepseek-flash` outputs clean spoken Chinese (`12×2=24`) without raw LaTeX delimiters, whereas `doubao-seed-2-2-turbo` emits `\(12×2=24\)`, which degrades TTS pronunciation unless stripped.
2. **Counter-intuitive finding #1 — `none / low / high` do NOT separate latency or reasoning depth on fast/turbo models**:
   - Across all 20 turns (including the chicken-and-rabbit math problem), `reasoningChars` remained `0` for both models even under `reasoningEffort: "high"`. Once warm, `doubao` `deep` (`842 ms`) was even faster than earlier `fast` (`1,053 ms`) because upstream network jitter (`~200–400 ms`) exceeded any effort delta.
   - **Actionable implication**: Keeping `deep` pinned to a flash/turbo model while only changing `reasoningEffort: "high"` does not produce true deep reasoning. True tier separation requires binding `deep` to a dedicated reasoning model (e.g., `deepseek-official/deepseek-v4-pro` or `volcengine/doubao-seed-2-1-pro-260915`).
3. **Counter-intuitive finding #2 — `no_tools` protects tail latency rather than mean TTFT**:
   - On pure chat turns where no tool is called, `no_tools` vs `readonly` differed by only ~50–100 ms in TTFT on DSH; the real win of `no_tools` (paired with `speedPresets.mjs` tool-intent escape valve) is preventing accidental tool calls that previously caused **7 s–34 s** tail spikes.
4. **Counter-intuitive finding #3 — Hub submission RTT dominates non-streaming total time**:
   - `POST /turns` (`submitMs`: 753–1,845 ms) accounts for ~40–55% of `clientTotalMs`. In live voice sessions, perceived responsiveness (`ttfaMs`) depends on **ASR P50 (~450 ms) + Agent TTFT (~390 ms) + streaming TTS first chunk**, validating direct streaming TTS (PR `#1140`, `#1143`) over further micro-tuning of flash-model effort flags.

---

## 4. Adopted Guardrails & Deferred Options

- **Adopted**:
  - Default everyday StackChan voice preset: **`fast` (`no_tools` + `none`) + `deepseek-official/deepseek-flash`** (sub-400 ms TTFT, clean spoken output, automatic single-turn escape valve to `readonly` when camera/search/device intent is detected).
  - Track ongoing per-preset latency directly in gateway `e2eTelemetry.byPreset` and reproduce benchmarks via `node adapters/stackchan-gateway/scripts/bench-speed-presets.mjs`.
- **Rejected / Deferred**:
  - **Using `github-copilot/gemini-4-neon` for everyday voice chat**: Rejected due to ~9.85 s overseas TTFT bottleneck; reserve for explicit complex tasks.
  - **Relying on `reasoningEffort: "high"` alone on `deepseek-flash` / `doubao-seed-2-2-turbo` for deep thinking**: Deferred to a future per-preset model override (`deep` -> `deepseek-v4-pro` / `doubao-seed-2-1-pro`) when multi-model preset routing is needed.

# StackChan Speed Presets Live Benchmark (`deepseek-flash` vs `doubao-seed-2-2-turbo`)

- verified_at: 2026-12-29
- status: active
- tracks: `#1103`, `#1144`
- related_assets: `adapters/stackchan-gateway/src/speedPresets.mjs`, `adapters/stackchan-gateway/src/e2eTelemetry.mjs`, `adapters/stackchan-gateway/scripts/bench-speed-presets.mjs`, `adapters/dsh-plugin/src/runtime.mjs`
- recheck_trigger: Changing default StackChan voice models, adding per-preset model routing (`deep` -> reasoning pro model), or upgrading DSH / upstream DeepSeek / Volcengine reasoning effort semantics.

---

## 1. Test Environment & Protocol

- **Compute Host**: `home-dell-7400-dsh` (`dsh` `v0.2.136`, Linux, idle `cpuPct: 0%`), via `https://ai.cloga.cc`.
- **Measured Matrix (2026-12-29 06:01–06:03 CST, 20 turns, temp session deleted)**:
  - **Models**: `deepseek-official/deepseek-flash` vs. `volcengine/doubao-seed-2-2-turbo-261215`.
  - **Evaluated 3-Tier Matrix** (direct `POST /api/sessions/{id}/turns` overrides spanning `none` / `low` / `high`):
    - 极速 (`fast`): `no_tools` + `none`
    - 均衡探测 (`balanced_low`): `readonly` + `low` *(shipped `SPEED_PRESETS.balanced` in `speedPresets.mjs` / `bench-speed-presets.mjs` defaults to `readonly` + `none`, using `low` only if explicitly bound)*
    - 深入思考 (`deep`): `readonly` + `high`
  - **Prompts per cell** (after 1 cold warmup turn/model): 2× simple (`为什么天空是蓝色的？`) + 1× math (`鸡兔同笼共 12 个头、34 只脚，鸡和兔各几只？`).
- **Metrics**:
  - **Server TTFT (`reasoningMeta.ttftMs`)**: Time to first DSH output (`text-delta` or `reasoning-delta`, excluding Hub submit RTT). Persisted Hub messages do not store raw `reasoning-delta` text/tokens.
  - **Client Total (`clientTotalMs`)**: End-to-end wall-clock from `POST /turns` (incl. `submitMs` ~750–1,850 ms) to terminal assistant message.

---

## 2. Empirical Results

### 2.1 Controlled 2×3 Matrix (2026-12-29 06:01 CST)

| Model | Tier | Simple TTFT (ms) | Reasoning TTFT (ms) | Mean TTFT (ms) | Mean Client Total (ms) | `submitMs` Range | Output Chars (Simple / Math) | Voice Quality Note |
| --- | --- | --- | ---: | ---: | ---: | --- | --- | --- |
| `deepseek-official/deepseek-flash` | Warmup (cold) | 489 | — | 489 | 2,521 | 1,125 | 26 / — | Natural speech |
| `deepseek-official/deepseek-flash` | **极速 (`no_tools+none`)** | 506 / 312 | 345 | **388** | **2,633** | 895–1,501 | 62 / 111 | Natural speech, no LaTeX, correct (7鸡5兔) |
| `deepseek-official/deepseek-flash` | **均衡探测 (`readonly+low`)** | 452 / 428 | 596 | **492** | **2,130** | 784–947 | 62–65 / 110 | Natural speech, no LaTeX, correct |
| `deepseek-official/deepseek-flash` | **深入思考 (`readonly+high`)** | 258 / 490 | 512 | **420** | **2,356** | 772–1,431 | 63–69 / 111 | Same quality; flat total latency under `high` |
| `volcengine/doubao-seed-2-2-turbo-261215` | Warmup (cold) | 1,191 | — | 1,191 | 3,644 | 1,384 | 27 / — | Natural speech |
| `volcengine/doubao-seed-2-2-turbo-261215` | **极速 (`no_tools+none`)** | 1,282 / 806 | 1,072 | **1,053** | **4,717** | 1,131–1,800 | 43–46 / 141 | Correct, emits LaTeX `\(12×2=24\)` |
| `volcengine/doubao-seed-2-2-turbo-261215` | **均衡探测 (`readonly+low`)** | 2,198 / 993 | 784 | **1,325** | **4,120** | 778–1,845 | 40–47 / 120 | Correct, emits LaTeX |
| `volcengine/doubao-seed-2-2-turbo-261215` | **深入思考 (`readonly+high`)** | 961 / 795 | 771 | **842** | **2,990** | 753–1,298 | 42–47 / 118 | Correct, emits LaTeX; flat total latency under `high` |

### 2.2 Baseline Reference Runs (2026-12-28 23:15 CST, `s_174fb8a9d7a37fe1` + Direct Speech Probes)

| Target | Configuration | TTFT / Latency | Total / Note |
| --- | --- | ---: | --- |
| `deepseek-official/deepseek-flash` | `fast (no_tools+none)` / `balanced_low (readonly+low)` | **381 ms** / **326 ms** | 2,222 ms / 2,193 ms |
| `volcengine/doubao-seed-2-2-turbo-261215` | `fast` (cold) / `balanced_low` / `deep` (warm) | 1,214 / 1,931 / 681 ms | 3,775 / 3,817 / 2,832 ms |
| `github-copilot/gemini-4-neon` | `fast` (overseas reference) | **9,850 ms** | 11,820 ms (~25× slower TTFT than `deepseek-flash`) |
| Volcengine Realtime ASR 2.0 (`dell-7400` 13 live turns) | Direct LAN WS `seed-asr-realtime-2.0` | **451 ms** (P50) | 551 ms (P90), 0 fallbacks |
| Volcengine Direct TTS (`openspeech.bytedance.com`) | `seed-tts-1.0` 灿灿 / `seed-tts-2.0` Vivi 2.0 | **937 ms** / **1,130 ms** (warm) | 灿灿 cold 1,811 ms (16kHz `ogg_opus`) |
| Azure Direct TTS (`eastus`) | `zh-CN-XiaoxiaoNeural` | **651 ms** (warm) | cold 3,643 ms (16kHz `ogg_opus`) |

---

## 3. Expectation Check & Findings

1. **Matches expectations — Model hierarchy & voice cleanliness**:
   - `deepseek-flash` consistently delivers **300–500 ms TTFT** (**2.0×–2.7× faster** than `doubao-seed-2-2-turbo` across matched tiers: `2.71×` on `fast`, `2.69×` on `balanced_low`, `2.00×` on `deep`; overall ~`2.5×`, and **~25× faster** than overseas `gemini-4-neon`).
   - On arithmetic, `deepseek-flash` outputs clean spoken Chinese (`12×2=24`), while `doubao-seed-2-2-turbo` emits raw LaTeX `\(12×2=24\)`, degrading TTS pronunciation unless stripped.
2. **Counter-intuitive #1 — `none / low / high` do NOT separate latency or visible depth on fast/turbo models**:
   - Across all 20 turns, neither `clientTotalMs` nor visible reply length/structure grew under `high` (`doubao` warm `deep` `842 ms` TTFT / `2,990 ms` total beat earlier `fast` `1,053 ms` / `4,717 ms`, showing upstream jitter `~200–400 ms` dominated any effort delta). While Hub does not persist raw DSH `reasoning-delta` text, flat wall-clock completion and identical short replies indicate no extended thinking phase occurred.
   - **Action**: Pinning `deep` to a flash/turbo model with `reasoningEffort: "high"` does not create deep reasoning; bind `deep` to a dedicated reasoning model (e.g. `deepseek-v4-pro` or `doubao-seed-2-1-pro-260915`) when deep thinking is needed.
3. **Counter-intuitive #2 — `no_tools` protects tail latency more than mean TTFT**:
   - On pure chat turns, `no_tools` vs `readonly` differed by only ~50–100 ms in TTFT; the real win of `no_tools` (plus `speedPresets.mjs` tool-intent escape valve) is eliminating accidental tool calls that caused **7 s–34 s** tail spikes.
4. **Counter-intuitive #3 — Hub submission RTT dominates non-streaming total time**:
   - `POST /turns` (`submitMs`: 753–1,845 ms) accounts for ~40–55% of `clientTotalMs`. Live voice `ttfaMs` depends on **ASR P50 (~450 ms) + Agent TTFT (~390 ms) + streaming TTS first chunk**, validating direct streaming TTS (`#1140`, `#1143`).

---

## 4. Adopted & Deferred

- **Adopted**:
  - Everyday StackChan voice default: **`fast` (`no_tools` + `none`) + `deepseek-official/deepseek-flash`** (sub-400 ms TTFT, clean speech, single-turn escape valve to `readonly` on tool intent).
  - Monitor ongoing presets via `e2eTelemetry.byPreset`; reproduce shipped presets (`fast=no_tools+none`, `balanced=readonly+none`, `deep=readonly+high`) via `node adapters/stackchan-gateway/scripts/bench-speed-presets.mjs` (use direct `/turns` overrides to probe explicit `reasoningEffort: "low"`).
- **Rejected / Deferred**:
  - **`github-copilot/gemini-4-neon` for everyday voice**: Rejected (~9.85 s overseas TTFT); keep for explicit complex tasks.
  - **Relying on `reasoningEffort: "high"` alone on flash/turbo models**: Deferred to future per-preset model routing (`deep` -> `deepseek-v4-pro` / `doubao-seed-2-1-pro`).

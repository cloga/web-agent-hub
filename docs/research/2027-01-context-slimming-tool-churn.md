# 同轮工具上下文与重复执行：Slice 1

verified_at: 2027-01-01
recheck_trigger: 工具结果或错误钩子契约变化、模型前缀缓存策略变化、候选召回低于基线、重复执行回升、回查失效或脱敏规则变化。

## 决策

- [Anthropic：Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)：保留高信号材料，用引用按需取证。仅处理正在接收的新结果，禁止中途改历史消息、系统提示前缀或旧图。
- [Manus：Context Engineering for AI Agents](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus)：保持可复用前缀，借本地文件实现可逆压缩，保留错误信号。失败与成功走同一脱敏路径，不将失败当作缓存成功。
- 双端、只读前台与 Chief 共享 `read_tool_output_slice`。普通/语音默认 16000/6000 字符；保留 `WEB_AGENT_HUB_TOOL_OUTPUT_MAX_CHARS` 和 `WEB_AGENT_HUB_VOICE_TOOL_OUTPUT_MAX_CHARS`。`WEB_AGENT_HUB_TOOL_OUTPUT_SPILL=false` 恢复旧预览预算且不写盘。禁工具模式不注册。
- 仅保存规则脱敏后的 UTF-8；随机私有临时目录、独占文件，写前解除路径绑定。只读持有的文件描述符；按 UTF-16 偏移分页或按字面量定位。每文件 4 MiB，每会话 16、每进程 64 项 LRU，回合结束释放。超限或 I/O 失败明确标记无法回查，过期与跨轮拒绝。有限规则不能保证识别任意未知格式的秘密。
- 独立只读同参成功结果最多 64 项；依赖、写与未知调用隔断，切片每次校验有效期。普通单聊/语音分别在 25/8 次提示，可调 `HUB_DIRECT_TOOL_CALL_WARN` / `HUB_VOICE_TOOL_CALL_WARN`。重复读取或失败建议改策略，不触发收口、拒绝或中止。双端只上报计数 `toolSpills`、`toolCharsSaved`、`readCacheHits`、`softBudgetNudges`，不上传正文、查询、指针或图像哈希。
- DSH 在新图片块保存前按 SHA-256 去重；Copilot 的 Hub 工具返回文本和图片路径，没有对应的原生图片块保存接口。只处理各运行时暴露的可修改结果；不改写 SDK 已存储的会话。

## 固定集质量门

`node --test adapters/shared/test/context-slimming-ab-eval.test.mjs`，也随 Worker 单测运行。全部为合成夹具，无网络、无模型、无生产数据。

|指标|旧行为|候选|
|---|---:|---:|
|12 组关键证据可取得|5/12|12/12|
|其中旧截断丢失的中段|0/7|7/7|
|结果字符（含候选切片 JSON）|635345|148181（-76.68%）|
|15 次查询实际执行 / 重复执行|15 / 12|3 / 0|
|语音深挖步骤|15/15|15/15|
|相同图片注入块|2|1|

基线按旧头尾截断、失败直通、无缓存无提醒模拟；候选用已知字段名定向回查，门槛为 100% 可取、字符下降超过 65%、重复执行为零、深挖完整、合成秘密在预览/回读/写盘中零命中。另测写栅栏、跨轮拒绝、LRU、前缀不变与双端失败钩子。这是证据可达性与字符量，不是线上模型答对率、token、缓存命中率或延迟承诺。

拒绝热路径 LLM 二次总结、改写历史及硬砍合法深挖。跨轮剥离旧图延后至 `dsh-github-copilot` 实测前缀缓存、TTFT、费用和视觉召回后再决定。

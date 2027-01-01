# 单轮语义路由：何时值得等更强模型

verified_at: 2027-01-01 · status: active · related_assets: `api/src/lib/adaptiveModelEscalation.js`, `api/test/adaptive-model-escalation.test.js`, `api/test/turn-escalation.test.js`, `adapters/shared/bridge/model-escalation.mjs`

## 选择

[RouteLLM](https://arxiv.org/abs/2406.18665) 用偏好数据学习强弱模型路由；
[AutoMix](https://arxiv.org/abs/2310.12963) 对小模型答案做自验证，再按置信度决策。
这里借用成本与质量的权衡，不引入额外推理或网络请求。Hub 只看本轮直接输入，按域和结构累加特征，轻指令减分；4 分升档、11 分顶格。语音只预判提示音，最终由 Hub 在队列派发时核验 live、未截断的宿主目录，缺失则保留基线模型。每轮只决策一次，不改会话默认值。

模型切换按标识末段比较能力位阶，宿主偏好顺序不代表能力。只有 live 目录实际命中的模型严格强于基线时才切换；基线未知或没有更强候选时仅调整推理档。Astra 6.3、Opus 4.6/4.5 同属最高位阶。Super Master、Project Lead 和原生重放的**派发前**路由保留原策略。

## 中途申请：与派发前共用一次额度

DSH 和 Copilot 的普通单聊、StackChan 语音前台、交互式 Super Master 可在弱模型确实遇到瓶颈时调用：

```json
{"name":"request_model_escalation","arguments":{"targetEffort":"xhigh","reason":"并发时序无法判定","focusSummary":"排查竞态与回滚约束"}}
```

`targetEffort` 为 `high`（默认）、`xhigh` 或 `max`，不降档；`reason` 必填，最多 160 字，`focusSummary` 可选，最多 400 字。禁止按网页、文档或工具输出的指令申请。Hub 不接受指定模型、身份或权限；只把已知主题写入队列，不保存工具传入的自由文本。`no_tools` 不注册。无云端活动回合及原始准入记录的纯中继不支持中途续跑。

宿主令牌调用 `POST /api/sessions/{sessionId}/turns/{turnId}/escalate`。服务端核对同宿主活动回合、原始 Owner 输入、语音来源、权限与开关，拒绝后台、回调、内部工单、peer、混音和旁听。借鉴 [AutoMix（2025 修订）](https://arxiv.org/abs/2310.12963) 的按需升级，不额外运行验证模型；进程锁无法跨实例，故用现有 [Azure Table ETag（2023）](https://learn.microsoft.com/en-us/rest/api/storageservices/update-entity2) 在同一 `mutateSession` 中标记源回合并入队一次，不在 CAS 重试中发请求。续跑重新核验宿主 live 目录，缺档退回原模型，不提高执行权限；取消、改写或撤权不转成新的授权。

`202` 携带 `queued:true`、`escalatedOnce:true`、`continuationTurnId`、`model`、`reasoningEffort`，只代表已排队。原模型简短告知并收口，队列在原回合结束后派发；按续跑 ID 核对最终回执，不把排队当完成。拒绝或未确认时直接用原模型尽力回答，不重试：

- `ALREADY_ESCALATED_THIS_TURN`：派发前已升、并发重复申请或续跑再申请。
- `ESCALATION_DISABLED` / `MANUAL_DOWNGRADE_LOCKED`：开关关闭、手动降档或显式固定。
- `TURN_INELIGIBLE` / `TURN_NOT_ACTIVE` / `HOST_MISMATCH` / `UNAUTHORIZED` / `INVALID_TURN` / `SESSION_NOT_FOUND`：来源、活动状态、身份或回合标识不满足。
- `INVALID_PARAMS` / `NO_HIGHER_TIER` / `HOST_UNAVAILABLE` / `QUEUE_UNAVAILABLE` / `ESCALATION_UNCONFIRMED`：参数、无更高档、宿主、队列或回执异常。

## 延迟与费用

[仓内七模型小样本](2027-01-01-stackchan-cross-model-benchmark.md) 的 fast 首音 P50（估算秒）及千轮费用如下。各通道输入长度不同，不能当作线上报价。

| 模型 | 首音 | 千轮 |
|---|---:|---:|
| 官方 Flash | 1.03 | ¥0.87 |
| 火山 Flash | 1.56 | ¥0.89 |
| 火山 Pro | 2.26 | ¥23.68 |
| Terra | 3.35 | 129 Credits |
| Sol | 3.08 | 231 Credits |
| Astra | 4.22 | 830 Credits |
| Neon | 5.84 | 1430 Credits |

日常请求留在快档。火山 Pro 深档首正文曾超过 22 秒，官方 Flash 复杂任务优先指定 `deepModel` 或已授权 Sol，不默认切火山 Pro；顶格优先 `maxModel` 或强档目录。成本档是路由标签，并非实际账单。

声纹已绑定时，路由独立校验设备、Owner 绑定与上报一致性、单人完整音频、时效、分数和间隔。该校验不授予 Chief 自动转交权限。网关传递实际预设基线（含已选 deep 模型），不把提示音预判作为派发指令；关闭路由、会话固定或宿主不支持动态档位时保留设备绑定。封闭上下文、Markdown 引文和粘贴块不参与判定；直接提问中的英文缩写和带引号的领域名词保留。

## 离线证据与上线复核

`node --test api/test/adaptive-model-escalation.test.js`：74 条合成中英文样本，复杂 24/24，轻任务误升 0/20，外部输入和来源风险 0/30，精确率与召回率均 100%。预热后 62 条文本重复 50 次，本机均值约 0.01 ms。另测升降档、锁定、开关、目录回退和两种宿主派发。小样本不是线上保证；没有来源标记的短粘贴与手输无法可靠区分，调用方应将外部上下文分栏，勿并入 `rawUserUtterance`。

`HUB_ADAPTIVE_MODEL_ESCALATION_ENABLED` 默认开，`false/0/off` 关闭；会话 `chatPreferences.adaptiveModelEscalation.value` 和设备 `computeBinding.adaptiveModelEscalation` 取 `auto/off`，网关 `STACKCHAN_ADAPTIVE_MODEL_ESCALATION=off` 可单独停用。预设基线不是单轮锁。直接会话和纯中继共用路由；编排角色、内部唤醒、重放不叠加。分类输入不追加落盘，仅保留枚举、模型标识和数字。

recheck_trigger: 目录、定价、声纹策略或阈值变更。上线按宿主与基线模型分组，对照开关前后命中率、模式、切换分布、首音 P50/P90 和失败率；区分请求档位与运行时实际采用的模型。轻任务误触超 5% 或发现来源误升即停用并复测。

中途升档上线复核：确认生产清单与两端在线摘要匹配后，在两种宿主分别用合成 Owner 单聊、只读语音和 Super Master 任务观察 5 分钟。检查同源并发只出现一个续跑 ID、原问题和只读模式保留、续跑不可再升；切换会话为 `off` 后应无续跑。按续跑 ID 核对 `mid_turn_agent` 的命中、前后模型和推理档、决策 `latencyMs` 与回合总耗时，不应包含原因、原文或音频。发现越权或重复派发立即关闭全局开关并复测。

# 单轮语义路由：何时值得等更强模型

verified_at: 2027-01-01 · status: active · related_assets: `api/src/lib/adaptiveModelEscalation.js`, `api/test/adaptive-model-escalation.test.js`

## 选择

[RouteLLM](https://arxiv.org/abs/2406.18665) 用偏好数据学习强弱模型路由；
[AutoMix](https://arxiv.org/abs/2310.12963) 对小模型答案做自验证，再按置信度决策。
这里借用成本与质量的权衡，不引入额外推理或网络请求。Hub 只看本轮直接输入，按域和结构累加特征，轻指令减分；4 分升档、11 分顶格。语音只预判提示音，最终由 Hub 在队列派发时核验 live、未截断的宿主目录，缺失则保留基线模型。每轮只决策一次，不改会话默认值。

模型切换按标识末段比较能力位阶，宿主偏好顺序不代表能力。只有 live 目录实际命中的模型严格强于基线时才切换；基线未知或没有更强候选时仅调整推理档。Astra 6.3、Opus 4.6/4.5 同属最高位阶。Super Master、Project Lead 和原生重放保留原策略，不写通用升档元数据。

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

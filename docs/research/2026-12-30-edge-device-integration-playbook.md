# Edge Device Integration Playbook & Retrospective (StackChan Lessons)

- **verified_at**: `2026-12-30`
- **status**: active
- **recheck_trigger**: Onboarding a new Edge hardware category (camera, desktop companion, smart speaker, in-vehicle/wearable node), changing LAN relay hot-upgrade topology, or upgrading on-device firmware/voiceprint/VAD pipelines.
- **related_assets**:
  - `adapters/stackchan-gateway/src/gateway.mjs`
  - `adapters/stackchan-gateway/src/gatewayAsrTurn.mjs`
  - `adapters/stackchan-gateway/src/hubDeviceSync.mjs`
  - `adapters/stackchan-gateway/src/networkAlert.mjs`
  - `adapters/stackchan-gateway/src/speedPresets.mjs`
  - `adapters/stackchan-gateway/src/speakerProfile.mjs`
  - `adapters/stackchan-gateway/src/voiceprintAdaptive.mjs`
  - `adapters/stackchan-gateway/src/onnxVoiceprint.mjs`
  - `adapters/stackchan-gateway/src/vad.mjs`
  - `adapters/stackchan-gateway/scripts/patch-firmware-ota-retry.mjs`
  - `adapters/stackchan-gateway/scripts/patch-firmware-network-alert.mjs`
  - `api/src/lib/deviceAvailability.js`
  - `api/src/lib/deviceGatewayAuth.js`
  - `api/src/lib/deviceOtaRouter.js`
  - `api/src/lib/deviceRegistry.js`
  - `adapters/camera-device/src/index.mjs`
  - `.github/workflows/build-stackchan-firmware.yml`
  - `web/device-control.js`
  - `web/device-workspace.js`
  - `web/device-voiceprint-ui.js`

---

## 1. 拓扑与升级：就近中继 + 绝不轻易打断硬件长连接

### 踩坑与教训
- 早期实时音频与 OTA 经过云端容器网关时，遭遇冷启动 20 秒超时、反向代理源 IP 导致固件下载返回 `401`（PR `#1064`）以及公网长链路抖动。
- 切到本地局域网中继后，蓝绿热更新（PR `#1243`）如果直接切流而不保护活跃硬件 WebSocket，会在热更新瞬间踢掉正在对话的小机器人。

### 固化原则
1. **数据面就近，控制面云端**：Edge 实时音视频流必须走 **局域网就近中继（LAN Relay）+ 隧道兜底**（PR `#1239`），云端仅负责路由表、鉴权、会话编排与可观测性聚合。
2. **活跃度排空与长连接保护**：中继自更新必须纳入 `supervisor.mjs` 托管，按活跃度（对话中 / OTA 下载中 / 陪读或游戏进行中）排空，并优先保持硬件长连接不中断。

### 连接器混版契约（verified_at: 2026-12-31）

- 网关心跳的可选 `supportedCommands` 从连接器处理表生成；拍照和诊断同时记录工具名和现有 RPC 名，不扩展 Hub 命令权限。
- `GET /api/devices` 对 `devices` 和顶层 `relays` 返回默认连接器路由对应的能力（最多 64 个安全标识符）及 `connectorGatewayVersion`。不借用展示中继或其他中继的能力；旧网关心跳缺字段即清除旧声明。
- DSH/Copilot 只有看到非空声明且目标命令不在其中时才跳过派发；没有声明不等于不支持。已派发的命令返回 `Unknown command:` 时给出升级指引，不自动重试。
- 取舍参考：[MCP 能力协商](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#capability-negotiation)、[Kubernetes Discovery API](https://kubernetes.io/docs/concepts/overview/kubernetes-api/#discovery-api)；不做全局能力合并，也不按 semver 推断能力。变更路由或切流策略时重跑网关、Hub、共享工具的混版回归。

---

## 2. 固件与 OTA 生命线：控制面解耦 + 本地声光反馈

### 踩坑与教训
- 固件升级公版后，因 NVS `ota_url` 为空自动漂回上游默认地址；缓存 `lan_ota_url` 在切换 Wi-Fi 子网时触发 10 秒阻塞超时（PR `#1196`）。
- 上游固件 `UpdateStatusBar()` / `ShowNotification()` 为空实现，导致 Wi-Fi 断开或云端断网时机身毫无声光反应，用户误以为中继程序死机（PR `#1269`）。

### 固化原则
1. **NVS 存云端总入口，LAN 仅作加速缓存**：设备 NVS 持久化指向 Hub 统一 `/api/devices/ota`；局域网 `lan_ota_url` 仅作为带**同网段校验 + 2500ms 非阻塞 TCP 探测 + 3 次主入口回退重试**的加速缓存（`patch-firmware-ota-retry.mjs`），实现永不再接串口。
2. **两层独立断网提示**：
   - **Layer 1（中继 ↔ 云端断网）**：中继预合成并落盘缓存离线/恢复 Opus 语音（`networkAlert.mjs`），连续心跳网络失败或对话网络异常时，直接下发橙红灯 + 伤心表情 + 本地离线语音（且在 `tts:stop` 后重刷持久化灯效），恢复后自动清灯播报。
   - **Layer 2（硬件 ↔ Wi-Fi/中继断连）**：固件侧在 `SetStatus(ERROR)` 亮橙红灯，在断网回调写入 `last_error_message_` 防止被 `kDeviceStateIdle` 擦除，并播放带冷却的本地提示音（`patch-firmware-network-alert.mjs`）。

---

## 3. 实时多模态：流式全链路 + 「端侧小模型预筛，云端大模型兜底」

### 踩坑与教训
- 固定声学静音阈值在中文短指令与长思考停顿间顾此失彼；下行 Opus 缺少预缓冲容易首字吞音；纯云端轮询视觉既贵又慢。

### 固化原则
1. **全流式语音管线**：Realtime Streaming ASR + 双向 WS Streaming TTS + 5 帧预缓冲下行 Pacer（PR `#1134`、`#1143`），配合 **Sub-frame Silero + 中文语义分级静音 + 思考期续说合并**（见 `docs/research/2026-12-29-stackchan-long-turn-endpointing.md`）。
2. **端云协同降本提速**：高频预筛（GTCRN 降噪、Silero VAD、MoveNet 坐姿预筛、ONNX 3D-Speaker 声纹）全部在局域网中继本地完成；仅高价值事件升级云端 VLM/LLM 复核（PR `#1241`）。

---

## 4. 安全与能力边界：只读前台 + 异步派单，绝不靠正则猜意图

### 踩坑与教训
- 语音入口暴露于家庭开放环境（背景音、误听、儿童语音），放开本地写权限风险极高。
- 早期 `fast` 模式通过「默认 `no_tools` + 正则命中逃逸 `readonly`」提速，结果未命中关键词的合理只读查询（如 Prometheus 指标）被当成闲聊拦截，且频繁在 `no_tools` / `readonly` 间切换破坏 `copilot-worker` 的 warm `sessionKey` 缓存（PR `#1273`）。

### 固化原则
1. **永久只读前台**：服务端强制把语音设备锁在 `safe_readonly` / `readonly` 上限（`deviceGatewayAuth.js`，PR `#1262`）；所有写代码、部署、运维诉求通过 `handoff_to_chief(scope="action")` 无阻塞提交到全局「待你拍板」审批（PR `#1258`）。
2. **速度档位按推理深度与技能加载分层，不靠禁工具**：
   - **快速（`fast`）**：常驻 `readonly` + `disableSkills: true` + `reasoningEffort: 'none'` + 极简口语。
   - **均衡（`balanced`）**：常驻 `readonly` + `disableSkills: false` + `reasoningEffort: 'none'`。
   - **深入思考（`deep`）**：常驻 `readonly` + `disableSkills: false` + `reasoningEffort: 'high'` + 升杯强模型。

---

## 5. 可观测性：先建「分层归因账本」，再谈排障

### 踩坑与教训
- Edge 系统横跨「固件硬件 ↔ Wi-Fi ↔ 局域网中继 ↔ 云端 Hub ↔ 算力节点」五层。缺少跨层账本时，家庭宽带抖动、Wi-Fi `Ping timeout` 与程序崩溃全部混为一谈。

### 固化原则
1. **硬件与中继指标一等公民化**：固件定期上报 Wi-Fi RSSI/信道、电量/充电状态、内存与 `esp_reset_reason`（PR `#1252`）；中继上报进程 `startedAt` 与 `relayLifecycle`（PR `#1257`）。
2. **24h 可用性与根因归因账本**：云端 `deviceAvailability.js` 严格区分中继的 `network_or_sleep` / `program_crash` / `hot_update` 与硬件可达率，只对真实程序崩溃发异常告警，并对 E2E 各阶段（降噪/STT/TTFT/TTS）按模型与预设统计 P50/P90（PR `#1210`、`#1257`）。

---

## 6. 算法演进与控制面 UX：警惕「旧参数反噬」与「设置页膨胀」

### 踩坑与教训
- **旧阈值反噬**：声纹底层从 32 维频谱升级为 192 维 ONNX 3D-Speaker 后，前端仍保留 `0.68 / 0.75 / 0.82` 旧档位，用户点一次即把偏高阈值持久化覆盖默认值，导致本人远场/短句被误拒（PR `#1279`）。
- **设置页膨胀与抽风**：18 项控制垂直堆叠在一个长列表里，手机滑动找底部「声纹」时误触全宽音量滑块直接归零；30 秒后台轮询与 4 秒提示条消失反复整树重建 DOM，导致莫名回到顶部和面板折叠（PR `#1277`）。

### 固化原则
1. **模型升级必须带阈值与迁移原子交付**：底层算法切换时，前端预设档位、默认阈值、异常高阈值提醒与数据兼容必须同步上线；生物特征/声纹类能力优先采用**短句动态放宽 + 对话粘性 + 锚点保护的多子中心无监督自学习**（`voiceprintAdaptive.mjs`），减少人工标注负担。
2. **移动优先的防误触控制面**：
   - 外设设置按 **「常用 / 核心配置 / 安全 / 诊断」4 个平级 Tab** 分区，高频与安全项一步直达。
   - 关键数值（如音量）用防误触步进按钮 + 显式静音开关替代全宽滑块。
   - 状态提示就地更新不触发整页重绘；后台刷新必须保留 `scrollTop`、展开态，并在用户编辑输入控件时跳过打断。

---

## 7. 通用边缘设备底座泛化蓝图（去 StackChan 硬编码）

随着后续接入**摄像头**、**智能小车**等多品类边缘硬件，当前代码中仍存在若干按 StackChan 单品类硬编码的耦合点，建议沉淀为统一的边缘底座：

1. **网络路由与中继底座去品类化**：
   - 现状：`api/src/lib/deviceOtaRouter.js` 大量依赖 `isStackChanDevice` 过滤与选路。
   - 目标：泛化为按 `deviceKind / capabilities` 选路的通用 Edge Relay 路由器，所有品类共享「双因子同网段校验（出口 IP + `/24` 子网）+ 局域网优先 + 公网/隧道兜底」以及 `supervisor.mjs` 蓝绿预热保活能力（PR `#1243`、`#1274`），更新中继时不打断摄像头推流或小车控制连接。
2. **多品类 OTA 清单与防变砖基线**：
   - 现状：`.github/workflows/build-stackchan-firmware.yml` 与 OTA 路由面向单一固件产物。
   - 目标：云端 `/api/devices/ota` 按 `(deviceClass, board, channel)` 返回版本清单与 `sha256`，LAN 中继统一承担局域网固件缓存代理；MCU/ESP32 类设备强制采用 **双分区（`ota_0`/`ota_1`）+ 启动自检通过后再 `mark_app_valid`** 的自动回滚契约，同时坚持「NVS 存云端主入口 + LAN 仅作 2.5s 非阻塞加速缓存」，彻底消除串口救砖。
3. **能力声明（Capability Schema）替代写死命令白名单**：
   - 现状：`api/src/lib/deviceRegistry.js` 将 `ALLOWED_DEVICE_COMMANDS`（如 `move_head`、`set_led`、`bind_werewolf`）写死在注册中心。
   - 目标：底座仅统一收敛通用信封与生命周期命令（`heartbeat`、`diagnostics`、`ota`、`bind_session`、`trigger_update`），各品类在注册时声明自身 `capabilities` 与参数校验规则（如摄像头 `capture_photo / stream / ptz / motion_trigger`；小车 `drive / stop / patrol / dock`）。
4. **统一健康与 24h 可用性账本**：
   - 所有边缘设备及其中继默认接入 `deviceAvailability.js`（网络抖动 vs 程序崩溃归因）与标准硬件健康字段（RSSI、电量/供电、温度/内存、`reset_reason`）。

---

## 8. 后续品类专项规范：摄像头与智能小车

### 8.1 摄像头（Camera）
现有 `adapters/camera-device` 已实现隐私优先的按需单帧抓拍（`capture_photo`）；面向常驻/多路摄像头需补齐：
1. **端侧视觉预筛 + 云端 VLM 复核**：复用 StackChan 坐姿检测范式，帧差/运动检测、YOLO/MoveNet 等高频推理下沉到 LAN 中继本地执行，仅在命中高价值事件时上传关键帧给云端 VLM 复核，避免 24h 视频流直推云端。
2. **双模隐私传输**：默认零后台上传；实时预览走局域网 MJPEG/WebRTC，外网按需经隧道按需拉流；显式暴露镜头状态/隐私开关与采样指示。
3. **长连与健康观测**：对 `rtsp://` / UVC 设备补齐断流指数退避重连，并将抓拍成功率、丢帧率与在线率接入 24h 可用性账本。

### 8.2 智能小车（Mobile Robot）
与桌面静态设备最大的本质差异在于**物理执行风险**与**移动弱网环境**，接入前必须固化以下硬约束：
1. **固件级急停看门狗（Dead-man's Switch）**：绝不依赖云端下发 `stop`。底盘 MCU 只要超过 `300~500ms` 未收到有效控制心跳、Wi-Fi/WS 断开或避障/悬崖传感器触发，**本地立即 `vel=0` 急停**并给出声光告警。
2. **决策面与控制面分层 + 硬限幅**：云端 Agent 仅下发高层任务或受限动作（强制携带最大速度、单次位移/时长上限、电量下限与地理/防撞护栏），底盘 PID、实时避障与紧急制动全部在 MCU 或车载中继本地闭环；高风险动作仍走审批护栏。
3. **移动漫游与弱网容错**：跨 AP 漫游伴随 RSSI 剧烈波动和瞬时丢包，控制链路优先走本地低延迟轻量心跳（必要时车载中继直连底盘），低电量或弱信号时自动拒接巡航任务并原地安全待命/回充。

### 8.3 分阶段演进路线（小步快跑）
- **Step 1（底座泛化）**：泛化 `deviceOtaRouter.js` 支持多 `deviceKind / board` 路由与 OTA 分发；将 Hub 同步、健康上报、24h 可用性归因与中继蓝绿保活抽离为共享 `edge-relay-core`。
- **Step 2（摄像头增强）**：为 `adapters/camera-device` 接入通用健康/可用性账本、LAN 本地视觉预筛钩子与按需实时预览流。
- **Step 3（小车安全契约先行）**：先固化「MCU 急停看门狗 + 速度/时长/电量硬限幅 + OTA 双分区自检回滚」标准模板，再落地首台小车适配器。

---

## 9. 新 Edge 设备接入 Checklist（交付前必核）

- [ ] **拓扑与热更新**：实时媒体/控制流走局域网中继 + 隧道兜底，热更新具备活跃度排空与长连接保护。
- [ ] **固件与 OTA**：NVS 永存云端总入口、LAN 仅作带同网段校验的非阻塞加速缓存；支持 `sha256` 校验与双分区启动自检回滚。
- [ ] **离线体验**：中继断云端有本地缓存语音/灯效；硬件断 Wi-Fi 有机身本地灯/屏/提示音。
- [ ] **权限与物理安全**：默认锁死 `readonly` 前台，写操作走异步审批派单；涉及物理移动/执行器（小车/云台）必须具备固件级超时急停看门狗与速度/时长硬限幅。
- [ ] **隐私与端云协同**：摄像头类设备默认零后台上传、具备显式隐私态，高频视觉推理优先在 LAN 中继预筛后再交云端 VLM 复核。
- [ ] **可观测性**：接入 24h 可用性账本（网络 vs 程序归因）、硬件健康字段与阶段耗时 P50/P90。
- [ ] **防误触与稳定性**：移动端 360px 零溢出、分 Tab 导航、防误触关键控件、刷新保留滚动与折叠态。

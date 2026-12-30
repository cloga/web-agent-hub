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

## 7. 新 Edge 设备接入 Checklist（交付前必核）

- [ ] **拓扑**：实时媒体走局域网中继 + 隧道兜底，热更新具备活跃度排空。
- [ ] **离线体验**：中继断云端有本地缓存语音/灯效；硬件断 Wi-Fi 有机身本地灯/屏/提示音。
- [ ] **权限边界**：默认锁死 `readonly` 前台，写操作统一走异步审批派单，不用正则决定工具开关。
- [ ] **可观测性**：接入 24h 可用性账本（网络 vs 程序归因）、硬件健康字段与阶段耗时 P50/P90。
- [ ] **防误触与稳定性**：移动端 360px 零溢出、分 Tab 导航、防误触关键控件、刷新保留滚动与折叠态。

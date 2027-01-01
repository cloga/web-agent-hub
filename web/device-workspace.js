(() => {
  'use strict';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  const GATEWAY_URL_STORAGE_KEY = 'hub_stackchan_gateway_url';

  function loadSavedGatewayUrl() {
    try { return String(window.localStorage?.getItem(GATEWAY_URL_STORAGE_KEY) || '').trim(); } catch { return ''; }
  }

  function saveGatewayUrl(url) {
    try {
      const clean = String(url || '').trim().replace(/\/+$/, '');
      if (clean) window.localStorage?.setItem(GATEWAY_URL_STORAGE_KEY, clean);
      else window.localStorage?.removeItem(GATEWAY_URL_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }

  function buildStackChanSetupPrompt(gatewayUrl) {
    const cleanUrl = String(gatewayUrl || '').trim().replace(/\/+$/, '') || 'https://<your-stackchan-gateway-host>';
    return [
      '请帮我把通过 USB-C 连接到本机的 M5Stack StackChan 机器人接入 Web Agent Hub（全自动完成，严禁在日志或回复中打印任何明文 token）：',
      '1. 检查本机 USB 串口设备（Linux 查看 `/dev/ttyACM*` / `/dev/ttyUSB*`，Windows 查看 COM 口）确认 StackChan 已连接。',
      '2. 检查并准备 ESP-IDF v6.1 环境；拉取官方开源固件 `https://github.com/m5stack/StackChan` 的 `firmware/` 目录并执行 `python3 ./fetch_repos.py`。',
      `3. 从本机 \`~/.web-agent-hub/stackchan-cloud.env\`（或对应环境变量）读取 \`STACKCHAN_OTA_TOKEN\`，在 \`firmware/sdkconfig.defaults.local\` 写入：\`CONFIG_OTA_URL="${cleanUrl}/xiaozhi/ota/?token=<STACKCHAN_OTA_TOKEN>"\` 与 \`CONFIG_STACKCHAN_AI_AUDIO_TRIAL=y\`（如方便可同时配置更顺口的中文唤醒词）。`,
      '4. 执行 `idf.py build flash` 将固件刷入 StackChan，刷完后监控串口确认开机成功请求 `/xiaozhi/ota/` 并连上 WebSocket。',
      `5. 访问 \`${cleanUrl}/healthz\` 验证 \`connectedDevices\` 出现设备且已上线，回报脱敏验收结果。`,
    ].join('\n');
  }

  function buildCameraSetupPrompt() {
    const origin = window.location?.origin || 'https://<your-hub-host>';
    return [
      '请帮我把本机的 USB 摄像头 / 山狗（PC 摄像头模式）/ 笔记本自带摄像头接入 Web Agent Hub 的 Devices 面板（严禁打印任何明文 token）：',
      '1. 确认本机已安装 `ffmpeg` 且存在可用摄像头设备（Linux 检查 `/dev/video*`，Windows 检查 DirectShow 视频设备）。',
      `2. 在本机 \`web-agent-hub\` 仓库拉取最新 \`origin/main\`，执行 \`bash adapters/camera-device/scripts/install-ubuntu-systemd.sh\`（或在 Windows 运行 \`adapters/camera-device/src/index.mjs\`，目标 Hub 为 \`${origin}\`）。`,
      '3. 确认服务启动成功并向 Hub 上报 `kind: "camera"` 心跳，回报脱敏状态。',
    ].join('\n');
  }

  async function copyPromptText(text, successMsg, onFeedback) {
    try {
      if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); onFeedback?.(successMsg, 'ok'); return true; }
    } catch { /* fallback below */ }
    try {
      const ta = Object.assign(document.createElement('textarea'), { value: text, className: 'sr-only' });
      ta.setAttribute('readonly', '');
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      onFeedback?.(successMsg, 'ok');
      return true;
    } catch { onFeedback?.('复制失败，请检查浏览器剪贴板权限', 'error'); return false; }
  }

  function buildOnboardingSection(scopeKind = '', { openByDefault = false, isBusy = false, onFeedback = null } = {}) {
    const scope = (scopeKind === 'stackchan' || scopeKind === 'camera') ? scopeKind : '';
    const showStackChan = !scope || scope === 'stackchan';
    const showCamera = !scope || scope === 'camera';
    const box = el('details', 'device-setup-box');
    if (openByDefault) box.open = true;
    const summaryText = scope === 'camera' ? '接入新摄像头（USB / 山狗 / 笔记本 / RTSP）'
      : (scope === 'stackchan' ? '接入新 StackChan（USB-C Agent 自助刷机）' : '接入新外设（Agent 自助刷机 / 安装 Prompt）');
    box.appendChild(el('summary', 'device-setup-summary', summaryText));
    const body = el('div', 'device-setup-body');
    let urlInput = null;
    if (showStackChan) {
      urlInput = Object.assign(document.createElement('input'), {
        type: 'url', className: 'device-setup-input', value: loadSavedGatewayUrl(),
        placeholder: '公网网关地址（如 https://sc.example.com）',
      });
      urlInput.dataset.deviceGatewayUrl = '1';
      urlInput.addEventListener('change', () => saveGatewayUrl(urlInput.value));
      body.appendChild(urlInput);
    }
    const row = el('div', 'device-setup-actions');
    if (showStackChan) {
      const btn = el('button', 'device-setup-btn is-primary', '复制 StackChan 自助刷机 Prompt');
      btn.type = 'button';
      btn.disabled = Boolean(isBusy);
      btn.dataset.copyStackchanPrompt = '1';
      btn.addEventListener('click', () => {
        const val = urlInput ? urlInput.value : loadSavedGatewayUrl();
        saveGatewayUrl(val);
        copyPromptText(buildStackChanSetupPrompt(val), '已复制 StackChan 自助刷机 Prompt，粘贴给连了 USB-C 的 Agent 即可', onFeedback);
      });
      row.appendChild(btn);
    }
    if (showCamera) {
      const btn = el('button', `device-setup-btn${showStackChan ? '' : ' is-primary'}`, '复制摄像头接入 Prompt');
      btn.type = 'button';
      btn.disabled = Boolean(isBusy);
      btn.dataset.copyCameraPrompt = '1';
      btn.addEventListener('click', () => {
        copyPromptText(buildCameraSetupPrompt(), '已复制摄像头自助接入 Prompt，粘贴给接了摄像头的电脑 Agent 即可', onFeedback);
      });
      row.appendChild(btn);
    }
    body.appendChild(row);
    box.appendChild(body);
    return box;
  }

  const FALLBACK_VOICE_COMMANDS = {
    layer1: [
      { id: 'new_phase', title: '开启新阶段', examples: ['新开对话', '换个话题', '开启新阶段'] },
      { id: 'switch_session', title: '切换会话', examples: ['切到总管', '切回默认', '切换到会话…'] },
      { id: 'stop_speaking', title: '立即打断', examples: ['闭嘴', '停一下', '别说了'] },
      { id: 'switch_speech_provider', title: '切换语音引擎', examples: ['切换语音到火山', '切换语音到Azure', '切换语音到自动'] },
      { id: 'switch_voice', title: '切换音色', examples: ['换个音色', '换男声', '换女声'] },
      { id: 'set_volume', title: '调节音量', examples: ['大声点', '小声点', '音量调到50', '静音'] },
      { id: 'werewolf_control', title: '狼人杀模式', examples: ['玩狼人杀', '退出狼人杀'] },
    ],
    layer2: [
      { id: 'agent_natural', title: '自然语言交给 Agent', examples: ['换个更聪明的模型', '看看我桌上是什么', '查天气 / 日程 / 副屏'] },
    ],
  };

  const cheatOpenState = new Map();
  function buildVoiceCommandCheatSheet(device) {
    const raw = device?.voiceCommands, devKey = String(device?.deviceId || 'default');
    const layer1 = Array.isArray(raw?.layer1) && raw.layer1.length > 0 ? raw.layer1 : FALLBACK_VOICE_COMMANDS.layer1;
    const layer2 = Array.isArray(raw?.layer2) && raw.layer2.length > 0 ? raw.layer2 : FALLBACK_VOICE_COMMANDS.layer2;
    const box = el('details', 'dw-voice-cheat'); box.dataset.voiceCommandCheatSheet = '1';
    if (cheatOpenState.get(devKey) === true) box.open = true;
    box.addEventListener('toggle', () => { cheatOpenState.set(devKey, box.open); });
    box.appendChild(el('summary', 'dw-voice-cheat-summary', `语音口令清单（${layer1.length} 项本地快指令 + 自然语言）`));
    const body = el('div', 'dw-voice-cheat-body');
    const appendGroup = (heading, items) => {
      body.appendChild(el('div', 'dw-voice-cheat-group', heading));
      for (const item of items) {
        const row = el('div', 'dw-voice-cheat-row'), chips = el('div', 'dw-voice-cheat-chips');
        row.appendChild(el('span', 'dw-voice-cheat-title', item.title || item.id));
        for (const ex of (Array.isArray(item.examples) ? item.examples : [])) chips.appendChild(el('span', 'dw-voice-cheat-chip', ex));
        row.appendChild(chips); body.appendChild(row);
      }
    };
    appendGroup('第一层 · 本地快指令（短句 ≤16 字，毫秒响应）', layer1);
    appendGroup('第二层 · 自然语言（交给 Agent + 受限工具）', layer2);
    box.appendChild(body);
    return box;
  }

  function stripRelayPrefix(raw) {
    return String(raw || '').trim().replace(/^stackchan-/i, '');
  }

  function resolveRelayMachineName(device, override = null) {
    const rawMode = String(override?.mode ?? device?.relayMode ?? '').trim().toLowerCase();
    const mode = rawMode === 'auto' || rawMode === 'cloud' ? rawMode : 'lan';
    const preferredHost = String(
      override && Object.prototype.hasOwnProperty.call(override, 'relayHostId')
        ? (override.relayHostId || '')
        : (device?.preferredRelayHostId || ''),
    ).trim();
    if (mode === 'cloud' && !preferredHost) return '';
    const relays = Array.isArray(device?.relays) ? device.relays : [];
    if (preferredHost) {
      const matched = relays.find((r) => String(r?.hostId || '').trim() === preferredHost || String(r?.relayId || '').trim() === preferredHost);
      return String(matched?.displayName || stripRelayPrefix(preferredHost)).trim();
    }
    const rawActive = device?.activeRelay;
    const activeRelay = rawActive && typeof rawActive === 'object'
      ? String(rawActive.displayName || stripRelayPrefix(rawActive.hostId || rawActive.relayId)).trim()
      : stripRelayPrefix(rawActive);
    if (activeRelay) return activeRelay;
    const firstOnline = relays.find((r) => r?.online);
    if (firstOnline) return String(firstOnline.displayName || stripRelayPrefix(firstOnline.hostId || firstOnline.relayId)).trim();
    return '';
  }

  function isHostOnRelayMachine(host, relayMachine) {
    const normRelay = String(relayMachine || '').trim().toLowerCase();
    if (!normRelay || !host) return false;
    const machine = String(host.machine || '').trim().toLowerCase();
    if (machine) return machine === normRelay;
    const hid = String(host.hostId || '').trim().toLowerCase();
    return normRelay.length >= 3 && hid.includes(normRelay);
  }

  function groupComputeHostsByRelay(device, hostList, selectedHostId = '', relayOverride = null) {
    const list = Array.isArray(hostList) ? hostList : [];
    const relayMachine = resolveRelayMachineName(device, relayOverride);
    const selectedId = String(selectedHostId || '').trim();
    const sameMachine = [];
    const otherOnline = [];
    let offlineBound = null;

    for (const h of list) {
      if (!h || !h.hostId) continue;
      const isSelected = Boolean(selectedId && h.hostId === selectedId);
      const onRelay = relayMachine ? isHostOnRelayMachine(h, relayMachine) : false;
      if (h.online) {
        if (onRelay) sameMachine.push(h);
        else otherOnline.push(h);
      } else if (isSelected) {
        offlineBound = h;
      }
    }
    const preferredLocal = sameMachine.find((h) => String(h.runtimeTag || '').toUpperCase() === 'DSH') || sameMachine[0] || null;
    return {
      relayMachine,
      sameMachine,
      otherOnline,
      offlineBound,
      recommendedHostId: preferredLocal ? preferredLocal.hostId : '',
    };
  }

  function formatComputeHostOptionLabel(h) {
    const tags = [h.runtimeTag, h.osTag, h.online ? '在线' : '离线'].filter(Boolean).join(' · ');
    return tags ? `${h.displayName} (${tags})` : h.displayName;
  }

  function buildComputeSelectRow(device, { hostList = [], selectedHostId = '', isBusy = false, onChange = null } = {}) {
    const grouped = groupComputeHostsByRelay(device, hostList, selectedHostId);
    const effectiveSelected = String(selectedHostId || '').trim();
    const select = document.createElement('select');
    select.className = 'device-select';
    select.setAttribute('data-device-compute-select', '');
    select.setAttribute('aria-label', '算力节点');
    select.disabled = Boolean(isBusy);

    const addOption = (parent, value, label) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      if (value === effectiveSelected) opt.selected = true;
      parent.appendChild(opt);
    };

    addOption(select, '', '选择算力节点（Compute）');
    if (grouped.relayMachine && grouped.sameMachine.length > 0) {
      const localGroup = document.createElement('optgroup');
      localGroup.label = `当前中继同机（推荐 · ${grouped.relayMachine}）`;
      for (const h of grouped.sameMachine) addOption(localGroup, h.hostId, formatComputeHostOptionLabel(h));
      select.appendChild(localGroup);
      if (grouped.otherOnline.length > 0) {
        const remoteGroup = document.createElement('optgroup');
        remoteGroup.label = '其他在线算力（跨机）';
        for (const h of grouped.otherOnline) addOption(remoteGroup, h.hostId, formatComputeHostOptionLabel(h));
        select.appendChild(remoteGroup);
      }
    } else {
      for (const h of grouped.otherOnline) addOption(select, h.hostId, formatComputeHostOptionLabel(h));
    }
    if (grouped.offlineBound) {
      const offGroup = document.createElement('optgroup');
      offGroup.label = '当前已绑定（离线）';
      addOption(offGroup, grouped.offlineBound.hostId, formatComputeHostOptionLabel(grouped.offlineBound));
      select.appendChild(offGroup);
    }

    select.addEventListener('change', () => onChange?.(select.value));
    const row = el('div', 'device-config-row');
    row.append(el('span', 'device-config-label', '算力'), select);
    return { row, grouped };
  }

  function formatRelayPillText(device) {
    const raw = String(device?.relayMode || '').trim().toLowerCase();
    const mode = raw === 'auto' || raw === 'cloud' ? raw : 'lan';
    const prefix = mode === 'auto' ? '自动' : (mode === 'cloud' ? '公网' : 'LAN');
    if (device?.activeRelay?.online) return `${prefix} · ${String(device.activeRelay.displayName || device.activeRelay.hostId || 'LAN').trim()}`;
    if (mode !== 'cloud') return '';
    const pref = String(device?.preferredRelayHostId || '').trim();
    const matched = pref ? (device?.relays || []).find((r) => r?.hostId === pref || r?.relayId === pref) : null;
    const label = String(matched?.displayName || stripRelayPrefix(pref)).trim();
    return label ? `公网 · ${label}` : '公网 Tunnel';
  }

  function buildRelayModeRow(device, { isBusy = false, onChange = null } = {}) {
    const rawMode = String(device?.relayMode || '').trim().toLowerCase();
    const mode = rawMode === 'auto' || rawMode === 'cloud' ? rawMode : 'lan';
    const preferredHost = String(device?.preferredRelayHostId || '').trim();
    const relays = Array.isArray(device?.relays) ? device.relays : [];
    const onlineCount = relays.filter((r) => r?.online).length;
    const makeSel = (attr, ariaLabel, opts, selectedVal) => {
      const s = Object.assign(document.createElement('select'), { className: 'device-select', disabled: Boolean(isBusy) });
      s.setAttribute(attr, ''); s.setAttribute('aria-label', ariaLabel);
      for (const [val, label] of opts) {
        const opt = Object.assign(document.createElement('option'), { value: val, textContent: label, selected: val === selectedVal });
        s.appendChild(opt);
      }
      return s;
    };
    const hostOpts = [['', onlineCount > 0 ? `自动（${onlineCount} 台在线）` : '自动（在线优先）']];
    const seenHosts = new Set();
    for (const relay of relays) {
      const hostKey = String(relay?.hostId || relay?.relayId || '').trim();
      if (!hostKey || seenHosts.has(hostKey)) continue;
      seenHosts.add(hostKey);
      const labelName = String(relay?.displayName || hostKey).trim();
      const capTag = relay?.lanUrl && relay?.publicUrl ? 'LAN+公网' : (relay?.publicUrl ? '仅公网' : '仅LAN');
      const statusTag = relay?.online ? (Number(relay?.hardwareCount) > 0 ? `在线·已连·${capTag}` : `在线·${capTag}`) : '离线';
      hostOpts.push([hostKey, `${labelName}（${statusTag}）`]);
    }
    if (preferredHost && !seenHosts.has(preferredHost)) hostOpts.push([preferredHost, `${stripRelayPrefix(preferredHost)}（离线）`]);
    const hostSelect = makeSel('data-device-relay-host-select', '中继宿主机', hostOpts, preferredHost);
    const modeSelect = makeSel('data-device-relay-mode-select', '网络通路', [['auto', '自动（同网/公网）'], ['lan', '仅局域网'], ['cloud', '强制公网']], mode);
    const emit = () => onChange?.(modeSelect.value, hostSelect.value);
    hostSelect.addEventListener('change', emit); modeSelect.addEventListener('change', emit);
    const hostHalf = el('div', 'device-config-half'); hostHalf.append(el('span', 'device-config-label', '中继'), hostSelect);
    const pathHalf = el('div', 'device-config-half'); pathHalf.append(el('span', 'device-config-label', '通路'), modeSelect);
    const row = el('div', 'device-config-row device-config-split'); row.append(hostHalf, pathHalf);
    return row;
  }

  const formatSpeedText = (v) => `${Number(v).toFixed(2).replace(/0$/, '')}x`;
  const formatPitchText = (v) => `${v > 0 ? `+${v}` : v}st`;

  function buildRangeSliderRow({ label, attr, ariaLabel, title = '', min, max, step, value, formatValue, parseValue, isBusy = false, onChange = null }) {
    const row = el('div', 'device-config-row');
    if (title) row.title = title;
    const val = el('span', 'device-volume-value', formatValue(value));
    const slider = Object.assign(document.createElement('input'), { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), className: 'device-volume-slider', disabled: Boolean(isBusy) });
    slider.setAttribute(attr, ''); slider.setAttribute('aria-label', ariaLabel);
    slider.addEventListener('input', () => { val.textContent = formatValue(parseValue(slider.value)); });
    slider.addEventListener('change', () => { const next = parseValue(slider.value); val.textContent = formatValue(next); onChange?.(next, formatValue(next)); });
    row.append(el('span', 'device-config-label', label), slider, val);
    return row;
  }

  const lastNonZeroVolume = new Map();
  function buildVolumeRow(device, { isBusy = false, onChange = null } = {}) {
    const devKey = String(device?.deviceId || 'default'), rawVol = device?.volume;
    const curVol = (typeof rawVol === 'number' && Number.isFinite(rawVol)) ? Math.max(0, Math.min(100, Math.round(rawVol))) : 70;
    if (curVol > 0) lastNonZeroVolume.set(devKey, curVol);
    const row = el('div', 'device-config-row'), group = el('div', 'dc-vol-group');
    group.setAttribute('data-device-volume-control', '');
    const mkBtn = (cls, txt, attr, aria, dis, fn) => { const b = el('button', cls, txt); b.type = 'button'; b.disabled = Boolean(isBusy || dis); b.setAttribute(attr, ''); if (aria) b.setAttribute('aria-label', aria); b.addEventListener('click', fn); return b; };
    const apply = (next) => { const v = Math.max(0, Math.min(100, Math.round(next))); if (v > 0) lastNonZeroVolume.set(devKey, v); device.volume = v; onChange?.(v); };
    const val = el('span', `dc-vol-val${curVol === 0 ? ' is-muted' : ''}`, curVol === 0 ? '已静音' : `${curVol}%`); val.setAttribute('data-device-volume-value', '');
    const muteBtn = mkBtn(`dc-vol-btn dc-vol-mute${curVol === 0 ? ' is-active' : ''}`, curVol === 0 ? '取消静音' : '静音', 'data-device-volume-mute', '', false, () => apply(curVol === 0 ? (lastNonZeroVolume.get(devKey) || 70) : 0)); muteBtn.setAttribute('aria-pressed', curVol === 0 ? 'true' : 'false');
    group.append(mkBtn('dc-vol-btn', '−', 'data-device-volume-dec', '降低音量', curVol <= 5, () => apply(Math.max(5, curVol - 5))), val, mkBtn('dc-vol-btn', '+', 'data-device-volume-inc', '提高音量', curVol >= 100, () => apply(Math.min(100, curVol === 0 ? 5 : curVol + 5))), muteBtn);
    row.append(el('span', 'device-config-label', '音量'), group); return row;
  }

  const READY_HARDWARE_WINDOW_MS = 24 * 60 * 60 * 1000;
  const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
  const normalizeKind = (d) => String(d?.kind || 'stackchan').trim().toLowerCase() || 'stackchan';
  const isCameraDevice = (d) => normalizeKind(d) === 'camera';
  function getHardwareCount(d) {
    if (Array.isArray(d?.connectedHardware)) return d.connectedHardware.length;
    if (typeof d?.hardwareCount === 'number' && d.hardwareCount >= 0) return d.hardwareCount;
    if (typeof d?.stackChanCount === 'number' && d.stackChanCount >= 0) return d.stackChanCount;
    return Array.isArray(d?.hardware) ? d.hardware.length : (d?.hardwareConnected ? 1 : 0);
  }
  function getDevicePresence(d) {
    if (!d?.online) return 'offline';
    if (getHardwareCount(d) > 0) return 'online';
    if (!isCameraDevice(d) && d?.hardwareReachable === false) return 'offline';
    if (!isCameraDevice(d) && d?.hardwareReachable === true) return 'ready';
    return 'standby';
  }
  function formatLastSeenTitle(d, en = false) {
    const ms = Date.parse(d?.lastHardwareSeenAt || '');
    if (!Number.isFinite(ms)) return '';
    const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (mins < 1) return en ? 'Last connected just now' : '上次连接：刚刚';
    if (mins < 60) return en ? `Last connected ${mins}m ago` : `上次连接：${mins} 分钟前`;
    const hrs = Math.round(mins / 60);
    return en ? `Last connected ${hrs}h ago` : `上次连接：${hrs} 小时前`;
  }
  function getPresenceLabels(d, en = false) {
    const kind = normalizeKind(d);
    const isCamera = kind === 'camera';
    const isStackChan = kind === 'stackchan';
    const presence = getDevicePresence(d);
    const hwCount = getHardwareCount(d);
    const sidebar = presence === 'offline' ? (en ? 'Offline' : '离线')
      : (presence === 'ready' ? (en ? 'Standby' : '待命')
        : (presence === 'standby' ? (en ? 'Idle' : '未连接')
          : (hwCount > 1 ? (en ? `${hwCount} online` : `${hwCount} 台在线`) : (en ? 'Online' : '在线'))));
    const badge = presence === 'online' ? '在线' : (presence === 'ready' ? '待命' : (presence === 'standby' ? '未连接' : '离线'));
    const hardware = isCamera
      ? (hwCount > 0 ? '已连摄像头' : '未连摄像头')
      : (hwCount > 0 ? (isStackChan ? `已连 ${hwCount} 台 StackChan` : `已连 ${hwCount} 台硬件`) : (presence === 'ready' ? (isStackChan ? '局域网在线（唤醒秒连）' : '局域网在线（待命）') : (d?.online && d?.hardwareReachable === false ? '未连硬件（局域网离线）' : '未连硬件')));
    return { presence, hwCount, sidebar, badge, hardware, title: presence === 'online' ? '' : formatLastSeenTitle(d, en) };
  }

  function buildSessionBarFragment(device, {
    isCamera = false,
    drawerOpen = false,
    isBusy = false,
    icon = null,
    stageUrl = '',
    feedbackText = '',
    feedbackKind = '',
    onCapture = null,
    onSpeak = null,
    onToggleSettings = null,
    renderDrawerCard = null,
  } = {}) {
    const frag = document.createDocumentFragment();
    const head = el('div', 'device-session-bar-head');
    const info = el('div', 'device-session-bar-info');
    if (icon) { icon.classList.add('device-session-bar-icon'); info.appendChild(icon); }
    const { presence, badge: statusText } = getPresenceLabels(device, false);
    info.append(
      el('span', 'device-session-bar-name', device.displayName || device.name || device.deviceId),
      el('span', `device-pill is-${presence}`, statusText),
    );
    const relayPillText = !isCamera ? formatRelayPillText(device) : '';
    if (relayPillText) info.appendChild(el('span', 'device-pill', relayPillText));
    if (!isCamera && device.cachedFirmware?.version) {
      info.appendChild(el('span', 'device-pill is-version', `FW v${String(device.cachedFirmware.version).replace(/^v/i, '')}`));
    }
    const speakerPill = !isCamera ? window.DeviceVoiceprintUi?.renderSpeakerPill?.(device?.diagnostics?.lastDiagnostics?.lastSpeaker || device?.lastDiagnostics?.lastSpeaker) : null;
    if (speakerPill) info.appendChild(speakerPill);
    const acts = el('div', 'device-session-bar-actions');
    const mkBtn = (label, primary, onClick) => {
      const btn = el('button', `device-action-btn${primary ? ' is-primary' : ''}`, label);
      btn.type = 'button';
      btn.disabled = Boolean(isBusy);
      btn.addEventListener('click', onClick);
      return btn;
    };
    if (onCapture) acts.appendChild(mkBtn('拍照', false, () => onCapture?.()));
    if (!isCamera && onSpeak) acts.appendChild(mkBtn('播报', false, () => onSpeak?.()));
    if (stageUrl) {
      const stageLink = el('a', 'device-action-btn', '副屏');
      stageLink.href = stageUrl; stageLink.target = '_blank'; stageLink.rel = 'noopener noreferrer';
      acts.appendChild(stageLink);
    }
    const cfgBtn = mkBtn(drawerOpen ? '收起设置' : '设备设置', drawerOpen, () => onToggleSettings?.());
    cfgBtn.dataset.deviceSessionSettings = '1';
    cfgBtn.setAttribute('aria-expanded', String(drawerOpen));
    acts.appendChild(cfgBtn);
    head.append(info, acts);
    frag.appendChild(head);
    const fb = el('div', feedbackText ? `device-feedback ${feedbackKind === 'error' ? 'is-error' : 'is-ok'}` : 'device-feedback hidden', feedbackText || '');
    fb.setAttribute('role', 'status');
    frag.appendChild(fb);
    if (drawerOpen && typeof renderDrawerCard === 'function') {
      const drawer = el('div', 'device-session-drawer');
      drawer.dataset.deviceSessionDrawer = device.deviceId;
      drawer.appendChild(renderDrawerCard());
      frag.appendChild(drawer);
    }
    return frag;
  }

  function createSvgEl(tag, attrs = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  function createDeviceIcon() {
    const svg = createSvgEl('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(
      createSvgEl('rect', { x: 4, y: 5, width: 16, height: 14, rx: 2 }),
      createSvgEl('circle', { cx: 9.5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      createSvgEl('circle', { cx: 14.5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' }),
      createSvgEl('path', { d: 'M9 19v2m6-2v2' }),
    );
    return svg;
  }

  function createCameraIcon() {
    const svg = createSvgEl('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(
      createSvgEl('path', { d: 'M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z' }),
      createSvgEl('circle', { cx: 12, cy: 14, r: 3.5 }),
    );
    return svg;
  }

  function createChevronIcon() {
    const svg = createSvgEl('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.append(createSvgEl('polyline', { points: '9 18 15 12 9 6' }));
    return svg;
  }

  function normalizeSpeechCapabilities(capData) {
    if (!capData?.providers || typeof capData.providers !== 'object') return null;
    const normalizeProviderCap = (raw) => {
      const configured = Boolean(raw?.configured);
      const rawCaps = raw?.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : null;
      return {
        configured,
        region: typeof raw?.region === 'string' ? raw.region : '',
        defaultVoice: typeof raw?.defaultVoice === 'string' ? raw.defaultVoice : '',
        realtimeModel: typeof raw?.realtimeModel === 'string' ? raw.realtimeModel : '',
        voices: Array.isArray(raw?.voices) ? raw.voices : [],
        operations: Array.isArray(raw?.operations) ? raw.operations : [],
        capabilities: rawCaps ? {
          realtimeAsr: rawCaps.realtimeAsr !== undefined ? Boolean(rawCaps.realtimeAsr) : configured,
          stt: rawCaps.stt !== undefined ? Boolean(rawCaps.stt) : configured,
          tts: rawCaps.tts !== undefined ? Boolean(rawCaps.tts) : configured,
        } : null,
        verified: raw?.verified && typeof raw.verified === 'object' ? raw.verified : null,
      };
    };
    return {
      defaultProvider: typeof capData.defaultProvider === 'string' ? capData.defaultProvider : 'auto',
      providers: {
        azure: normalizeProviderCap(capData.providers.azure),
        volcengine: normalizeProviderCap(capData.providers.volcengine),
      },
    };
  }

  function buildSpeechConfigRows(device, { speechCapabilities = null, isBusy = false, activeAsr = 'auto', activeTts = 'auto', onSelectSpeech = null, onPreviewVoice = null } = {}) {
    const frag = document.createDocumentFragment();
    const azureCap = speechCapabilities?.providers?.azure || null;
    const volcCap = speechCapabilities?.providers?.volcengine || null;
    const capLoaded = Boolean(speechCapabilities?.providers);
    const azureAsrReady = capLoaded
      ? Boolean(azureCap?.configured && (azureCap?.capabilities ? (azureCap.capabilities.realtimeAsr !== false || azureCap.capabilities.stt !== false) : true))
      : true;
    const volcAsrReady = capLoaded
      ? Boolean(volcCap?.configured && volcCap?.capabilities?.realtimeAsr !== false)
      : true;
    const azureTtsReady = capLoaded
      ? Boolean(azureCap?.configured && azureCap?.capabilities?.tts !== false)
      : true;
    const volcTtsReady = capLoaded
      ? Boolean(volcCap?.configured && volcCap?.capabilities?.tts !== false)
      : true;
    const volcModel = String(volcCap?.realtimeModel || volcCap?.verified?.checks?.realtimeAsr?.model || '').trim();
    const activeVoice = String(device?.speechVoice || '').trim();

    const makeRow = (label, attr, ariaLabel, options, value, onChange) => {
      const row = el('div', 'device-config-row');
      const sel = document.createElement('select');
      sel.className = 'device-select';
      sel.setAttribute(attr, '');
      sel.setAttribute('aria-label', ariaLabel);
      sel.disabled = Boolean(isBusy);
      for (const [val, lbl, disabled] of options) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = lbl;
        opt.disabled = Boolean(disabled);
        sel.appendChild(opt);
      }
      if (value !== undefined && value !== null) sel.value = value;
      sel.addEventListener('change', () => onChange(sel.value));
      row.append(el('span', 'device-config-label', label), sel);
      return row;
    };

    const asrOpts = [];
    if (activeAsr === 'auto') asrOpts.push(['auto', '未指定（建议改选具体引擎）', false]);
    asrOpts.push(
      ['volcengine', `火山豆包实时 ASR${volcModel ? ` (${volcModel})` : ''}${volcAsrReady ? '' : '（未开通/未验真）'}`, false],
      ['azure', `Azure 语音识别${azureAsrReady ? '' : '（未配置）'}`, false],
    );
    frag.appendChild(makeRow(
      'ASR',
      'data-device-asr-select',
      'ASR 语音识别提供方',
      asrOpts,
      activeAsr,
      (val) => onSelectSpeech?.({ asrProvider: val, ttsProvider: activeTts }, '已下发 ASR 识别引擎切换指令'),
    ));

    const azureVoices = Array.isArray(azureCap?.voices) ? azureCap.voices : [];
    const volcVoices = Array.isArray(volcCap?.voices) ? volcCap.voices : [];
    const inferVoiceProvider = (id) => {
      if (!id) {
        if (activeTts === 'azure' || activeTts === 'volcengine') return activeTts;
        if (azureTtsReady) return 'azure';
        if (volcTtsReady) return 'volcengine';
        return 'auto';
      }
      if (azureVoices.some((v) => v.id === id) || /^[a-z]{2,3}-[A-Z]{2}-.*Neural$/i.test(id)) return 'azure';
      if (volcVoices.some((v) => v.id === id) || /(?:bigtts|_v3_uranus_)/i.test(id) || /^(?:BV\d+|(?:zh|multi)_(?:female|male)_)/i.test(id)) return 'volcengine';
      return activeTts;
    };
    const voiceChoices = [
      ...azureVoices.map((v) => [
        v.id,
        `Azure · ${v.label || v.id}${capLoaded && !azureTtsReady ? '（未配置 TTS）' : ''}`,
        Boolean(capLoaded && !azureTtsReady && activeVoice !== v.id),
      ]),
      ...volcVoices.map((v) => [
        v.id,
        `火山 · ${v.label || v.id}${capLoaded && !volcTtsReady ? '（未开通 TTS）' : ''}`,
        Boolean(capLoaded && !volcTtsReady && activeVoice !== v.id),
      ]),
    ];
    if (capLoaded && !volcTtsReady && volcVoices.length === 0 && volcCap?.configured) {
      voiceChoices.push(['__volc_tts_unavail', '火山豆包语音（未开通 TTS）', true]);
    }
    if (activeVoice && !voiceChoices.some(([id]) => id === activeVoice)) voiceChoices.unshift([activeVoice, activeVoice, false]);
    const voiceOpts = [];
    if (!activeVoice) {
      const defaultVoiceLabel = activeTts === 'azure'
        ? `Azure 默认音色${capLoaded && !azureTtsReady ? '（未配置 TTS）' : ''}`
        : (activeTts === 'volcengine'
          ? `火山默认音色${capLoaded && !volcTtsReady ? '（未开通 TTS）' : ''}`
          : '未指定音色（请选择具体音色）');
      voiceOpts.push(['', defaultVoiceLabel, false]);
    }
    voiceOpts.push(...voiceChoices);
    const voiceRow = makeRow(
      '音色', 'data-device-voice-select', 'TTS 音色', voiceOpts, activeVoice,
      (val) => onSelectSpeech?.({ asrProvider: activeAsr, ttsProvider: inferVoiceProvider(val), voice: val }, '已下发音色切换指令'),
    );
    if (typeof onPreviewVoice === 'function') {
      const previewBtn = el('button', 'device-action-btn device-config-btn', '试听一句');
      previewBtn.type = 'button'; previewBtn.disabled = Boolean(isBusy); previewBtn.dataset.deviceVoicePreview = '1';
      previewBtn.addEventListener('click', () => onPreviewVoice());
      voiceRow.appendChild(previewBtn);
    }
    frag.appendChild(voiceRow);
    const curSpeed = (typeof device?.speechSpeed === 'number' && Number.isFinite(device.speechSpeed)) ? Math.round(Math.max(0.5, Math.min(2.0, device.speechSpeed)) * 100) / 100 : 1.0;
    const curPitch = (typeof device?.speechPitch === 'number' && Number.isFinite(device.speechPitch)) ? Math.max(-12, Math.min(12, Math.round(device.speechPitch))) : 0;
    frag.appendChild(buildRangeSliderRow({
      label: '语速', attr: 'data-device-speed-slider', ariaLabel: 'TTS 语速', title: 'TTS 播报语速倍率（0.5x 慢速 ~ 2.0x 快速，1.0x 为默认）',
      min: 0.5, max: 2.0, step: 0.05, value: curSpeed, formatValue: formatSpeedText,
      parseValue: (raw) => Math.round(Math.max(0.5, Math.min(2.0, Number(raw) || 1.0)) * 100) / 100,
      isBusy, onChange: (nextSpeed, txt) => onSelectSpeech?.({ speed: nextSpeed }, `已下发语速调整 (${txt})`),
    }));
    frag.appendChild(buildRangeSliderRow({
      label: '音调', attr: 'data-device-pitch-slider', ariaLabel: 'TTS 音调', title: 'TTS 音高偏移（-12 低沉 ~ +12 清脆，单位半音 st，0 为原声）',
      min: -12, max: 12, step: 1, value: curPitch, formatValue: formatPitchText,
      parseValue: (raw) => { const n = Number(raw); return Number.isFinite(n) ? Math.max(-12, Math.min(12, Math.round(n))) : 0; },
      isBusy, onChange: (nextPitch, txt) => onSelectSpeech?.({ pitch: nextPitch }, `已下发音调调整 (${txt})`),
    }));

    if (capLoaded && ((activeTts === 'volcengine' && !volcTtsReady) || (activeTts === 'azure' && !azureTtsReady))) {
      const unavailLabel = activeTts === 'volcengine' ? '火山豆包语音未开通 TTS' : 'Azure 语音未配置 TTS';
      frag.appendChild(el('div', 'dc-speech-warn', `${unavailLabel}，请改选已开通音色或前往「设置 → 云能力密钥」检查权限`));
    }
    return frag;
  }

  function extractDiagnosticErrors(device, formatEngineLabel) {
    const candidates = [device?.diagnostics?.lastDiagnostics, device?.lastDiagnostics, device?.diagnostics];
    const src = candidates.find((c) => c && typeof c === 'object' && (c.lastSttError || c.lastTtsError || c.lastTurnError || (typeof c.lastError === 'string' && c.lastError.trim()))) || null;
    if (!src) return [];
    const fmtProvider = typeof formatEngineLabel === 'function' ? formatEngineLabel : (v) => String(v || '');
    const items = [];
    const stageDefs = [
      ['lastSttError', 'ASR 识别'],
      ['lastTtsError', 'TTS 播报'],
      ['lastTurnError', 'Agent 对话'],
    ];
    for (const [field, defaultStageLabel] of stageDefs) {
      const err = src[field];
      if (!err || typeof err !== 'object') continue;
      const msg = String(err.userMessage || err.message || '').trim();
      const hint = String(err.hint || '').trim();
      const provider = String(err.provider || '').trim();
      const codeParts = [];
      if (provider) codeParts.push(fmtProvider(provider));
      if (err.code) codeParts.push(String(err.code));
      if (err.upstreamStatus) codeParts.push(`上游 HTTP ${err.upstreamStatus}`);
      else if (err.status) codeParts.push(`HTTP ${err.status}`);
      if (!msg && codeParts.length === 0 && !hint) continue;
      items.push({
        key: field,
        stageLabel: defaultStageLabel,
        metaText: codeParts.join(' · '),
        message: msg || '发生异常',
        hint,
      });
    }
    if (items.length === 0) {
      const fallbackErr = typeof src.lastError === 'string' ? src.lastError.trim() : '';
      if (fallbackErr) {
        items.push({ key: 'lastError', stageLabel: '最近异常', metaText: '', message: fallbackErr, hint: '' });
      }
    }
    return items;
  }

  function buildDiagnosticsBanner(device, { formatEngineLabel = null } = {}) {
    const items = extractDiagnosticErrors(device, formatEngineLabel);
    if (device?.volume === 0) items.unshift({ key: 'mutedVolume', stageLabel: '扬声器静音', message: device.diagnostics?.lastDiagnostics?.lastTtsMuted === true ? '最近一次播报的音量为 0%，因此无声。' : '当前音量为 0%，语音播报不会出声。', hint: '提高扬声器音量即可解除静音。' });
    if (items.length === 0) return null;
    const box = el('div', 'dc-diag-alert');
    box.setAttribute('role', 'alert');
    box.dataset.deviceDiagnostics = String(device?.deviceId || '');
    for (const item of items) {
      const row = el('div', 'dc-diag-item');
      row.dataset.diagStage = item.key;
      const head = el('div', 'dc-diag-head');
      head.appendChild(el('span', 'dc-diag-stage', item.stageLabel));
      if (item.metaText) head.appendChild(el('span', 'dc-diag-meta', item.metaText));
      row.appendChild(head);
      row.appendChild(el('div', 'dc-diag-msg', item.message));
      if (item.hint) row.appendChild(el('div', 'dc-diag-hint', item.hint));
      box.appendChild(row);
    }
    return box;
  }

  const SPEED_PRESET_SPECS = [
    { id: 'fast', label: '⚡ 快速', title: '极速口语（关闭思考 + 安全只读工具 + 不加载技能）', reasoningEffort: 'none' },
    { id: 'balanced', label: '⚖️ 均衡', title: '日常问答（关闭思考 + 安全只读工具 + 加载技能）', reasoningEffort: 'none' },
    { id: 'deep', label: '🧠 深入思考', title: '复杂问题深度推理（高推理深度 + 升杯强模型 + 完整只读工具与技能）', reasoningEffort: 'high' },
  ];

  function normalizeSpeedPreset(raw) {
    const key = String(raw || '').trim().toLowerCase();
    return SPEED_PRESET_SPECS.some((item) => item.id === key) ? key : '';
  }

  function formatSpeedPresetLabel(preset) {
    const key = normalizeSpeedPreset(preset);
    const spec = SPEED_PRESET_SPECS.find((item) => item.id === key);
    return spec ? spec.label : '';
  }

  function syncSpeedPresetWithReasoning(preset, reasoningEffort) {
    const key = normalizeSpeedPreset(preset);
    if (!key) return '';
    const spec = SPEED_PRESET_SPECS.find((item) => item.id === key);
    const effort = String(reasoningEffort || '').trim().toLowerCase();
    return spec && effort === spec.reasoningEffort ? key : '';
  }

  function buildSpeedPresetRow(device, { activePreset = '', isBusy = false, onSelect } = {}) {
    const current = normalizeSpeedPreset(activePreset);
    const row = el('div', 'device-config-row');
    const group = el('div', 'dc-preset-group');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', '响应速度预置模式');
    for (const spec of SPEED_PRESET_SPECS) {
      const active = current === spec.id;
      const btn = el('button', `dc-preset-btn${active ? ' is-active' : ''}`, spec.label);
      btn.type = 'button';
      btn.setAttribute('data-device-speed-preset-btn', spec.id);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.title = spec.title;
      btn.disabled = Boolean(isBusy);
      btn.addEventListener('click', () => onSelect?.(spec.id, spec));
      group.appendChild(btn);
    }
    row.append(el('span', 'device-config-label', '模式'), group);
    return row;
  }

  const CONFIG_FOOTER_CLEAN_TEXT = '语音、中继与音量即时生效；算力配置点击应用';
  const CONFIG_FOOTER_DIRTY_TEXT = '有未应用的算力配置更改';

  function updateConfigApplyFooter(footer, isDirty) {
    const hint = footer?.querySelector?.('[data-device-config-footer-hint]');
    if (!hint) return;
    hint.textContent = isDirty ? CONFIG_FOOTER_DIRTY_TEXT : CONFIG_FOOTER_CLEAN_TEXT;
    hint.classList.toggle('is-dirty', Boolean(isDirty));
  }

  function buildConfigApplyFooter({ isDirty = false, isBusy = false, onApply } = {}) {
    const footer = el('div', 'device-config-footer');
    footer.setAttribute('data-device-config-footer', '');
    const hint = el('span', `device-config-footer-hint${isDirty ? ' is-dirty' : ''}`, isDirty ? CONFIG_FOOTER_DIRTY_TEXT : CONFIG_FOOTER_CLEAN_TEXT);
    hint.setAttribute('data-device-config-footer-hint', '');
    const btn = el('button', 'device-action-btn is-primary device-config-btn', '应用配置');
    btn.type = 'button';
    btn.setAttribute('data-device-apply-config-btn', '');
    btn.disabled = Boolean(isBusy);
    btn.addEventListener('click', () => onApply?.());
    footer.append(hint, btn);
    return footer;
  }

  window.DeviceWorkspaceUi = {
    createDeviceIcon,
    createCameraIcon,
    createChevronIcon,
    buildSessionBarFragment,
    buildOnboardingSection,
    buildVoiceCommandCheatSheet,
    buildRelayModeRow,
    formatRelayPillText,
    buildComputeSelectRow,
    groupComputeHostsByRelay,
    resolveRelayMachineName,
    buildVolumeRow,
    normalizeSpeechCapabilities,
    buildSpeechConfigRows,
    buildDiagnosticsBanner,
    normalizeSpeedPreset,
    formatSpeedPresetLabel,
    syncSpeedPresetWithReasoning,
    buildSpeedPresetRow,
    buildConfigApplyFooter,
    updateConfigApplyFooter,
    getHardwareCount,
    getDevicePresence,
    getPresenceLabels,
    buildStackChanSetupPrompt,
    buildCameraSetupPrompt,
  };
})();

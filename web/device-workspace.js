(() => {
  'use strict';

  const feedCache = new Map();
  const inFlight = new Map();

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function isSafeMediaUrl(url) {
    if (typeof url !== 'string') return false;
    const clean = url.trim();
    if (!clean) return false;
    if (clean.startsWith('/') && !clean.startsWith('//')) return true;
    try {
      const parsed = new URL(clean);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  function formatTime(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function extractImages(messages) {
    const out = [];
    for (const msg of messages) {
      const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
      for (const att of atts) {
        const url = String(att?.url || att?.downloadUrl || '').trim();
        const mime = String(att?.mime || att?.contentType || '').toLowerCase();
        const name = String(att?.filename || att?.name || 'photo.jpg').trim();
        const isImg = mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(name);
        if (isImg && isSafeMediaUrl(url)) {
          out.push({ url, name, createdAt: msg?.createdAt || '' });
        }
      }
    }
    return out.slice(-12).reverse();
  }

  async function loadSessionFeed(sessionId, { force = false, onUpdated = null } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return [];
    if (!force && feedCache.has(sid)) return feedCache.get(sid);
    if (inFlight.has(sid)) return inFlight.get(sid);
    const req = (async () => {
      try {
        const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/messages?limit=25`, {
          credentials: 'same-origin',
        });
        if (!res.ok) return feedCache.get(sid) || [];
        const data = await res.json().catch(() => null);
        const list = Array.isArray(data?.messages) ? data.messages : (Array.isArray(data) ? data : []);
        const visible = list
          .filter((m) => m && m.hidden !== true && (m.role === 'user' || m.role === 'assistant'))
          .filter((m) => Boolean(String(m.content || '').trim() || (Array.isArray(m.attachments) && m.attachments.length > 0)))
          .slice(-20);
        feedCache.set(sid, visible);
        if (typeof onUpdated === 'function') onUpdated(sid, visible);
        return visible;
      } catch {
        return feedCache.get(sid) || [];
      } finally {
        inFlight.delete(sid);
      }
    })();
    inFlight.set(sid, req);
    return req;
  }

  function clearCache(sessionId = '') {
    if (sessionId) feedCache.delete(sessionId);
    else feedCache.clear();
  }

  function renderCameraPane(device, { sessionId, messages, onCapture, onRefreshFeed, isBusy }) {
    const pane = el('section', 'dw-pane dw-live-pane');
    const head = el('div', 'dw-pane-head');
    head.append(
      el('div', 'dw-pane-title', `实时视觉 · ${device.displayName || device.deviceId}`),
      (() => {
        const acts = el('div', 'dw-pane-head-actions');
        const capBtn = el('button', 'device-action-btn is-primary', '立即拍照');
        capBtn.type = 'button';
        capBtn.disabled = Boolean(isBusy);
        capBtn.addEventListener('click', () => onCapture?.(device));
        const refBtn = el('button', 'device-popover-icon-btn', '刷新画面');
        refBtn.type = 'button';
        refBtn.addEventListener('click', () => onRefreshFeed?.(sessionId));
        acts.append(capBtn, refBtn);
        return acts;
      })(),
    );
    pane.append(head);

    const images = extractImages(messages);
    const body = el('div', 'dw-gallery-body');
    if (images.length === 0) {
      body.append(el('div', 'dw-empty-state', sessionId
        ? '暂无抓拍照片 — 点击右上角「立即拍照」即可抓拍一帧高清画面并同步到当前会话'
        : '尚未绑定会话 — 在右侧绑定目标会话后，点「立即拍照」即可在此查看高清抓拍画廊'));
    } else {
      const grid = el('div', 'dw-photo-grid');
      for (const img of images) {
        const card = el('a', 'dw-photo-card');
        card.href = img.url;
        card.target = '_blank';
        card.rel = 'noopener noreferrer';
        const imgEl = document.createElement('img');
        imgEl.className = 'dw-photo-img';
        imgEl.src = img.url;
        imgEl.alt = img.name;
        imgEl.loading = 'lazy';
        const cap = el('span', 'dw-photo-caption', `${img.name}${img.createdAt ? ` · ${formatTime(img.createdAt)}` : ''}`);
        card.append(imgEl, cap);
        grid.append(card);
      }
      body.append(grid);
    }
    pane.append(body);
    return pane;
  }

  function renderLivePane(device, opts = {}) {
    const {
      isCamera = false,
      sessionId = '',
      sessionLabel = '',
      isBusy = false,
      onRefreshFeed = null,
      onSendMessage = null,
      onSpeakText = null,
      onCapture = null,
      onOpenInChat = null,
    } = opts;

    const messages = sessionId ? (feedCache.get(sessionId) || []) : [];
    if (sessionId && !feedCache.has(sessionId)) {
      void loadSessionFeed(sessionId, { onUpdated: () => onRefreshFeed?.(sessionId, { fromCache: true }) });
    }

    if (isCamera) {
      return renderCameraPane(device, { sessionId, messages, onCapture, onRefreshFeed, isBusy });
    }

    const pane = el('section', 'dw-pane dw-live-pane');
    const head = el('div', 'dw-pane-head');
    const titleText = sessionId
      ? `实时对话 · ${sessionLabel || sessionId}`
      : '实时对话 · 自动专属会话';
    head.appendChild(el('div', 'dw-pane-title', titleText));

    const headActs = el('div', 'dw-pane-head-actions');
    if (sessionId) {
      const openBtn = el('button', 'device-popover-icon-btn', '聊天页打开');
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => onOpenInChat?.(sessionId));
      const refBtn = el('button', 'device-popover-icon-btn', '刷新消息');
      refBtn.type = 'button';
      refBtn.addEventListener('click', () => onRefreshFeed?.(sessionId, { force: true }));
      headActs.append(openBtn, refBtn);
    }
    head.appendChild(headActs);
    pane.appendChild(head);

    const feed = el('div', 'dw-chat-feed');
    feed.dataset.dwChatFeed = '1';
    if (!sessionId) {
      feed.appendChild(el('div', 'dw-empty-state',
        '当前为「自动专属会话」模式 — 直接对 StackChan 开口说话，或在下方输入文字发送，系统会在所选算力上自动创建专属会话并同步全部对话与照片。'));
    } else if (messages.length === 0) {
      feed.appendChild(el('div', 'dw-empty-state', '该会话暂无消息记录 — 对 StackChan 说话或在下方输入文字即可开始对话。'));
    } else {
      for (const msg of messages) {
        const isUser = msg.role === 'user';
        const row = el('div', `dw-msg-row ${isUser ? 'is-user' : 'is-assistant'}`);
        const meta = el('div', 'dw-msg-meta');
        meta.append(
          el('span', 'dw-msg-role', isUser ? '我 / 语音' : 'Agent'),
          el('span', 'dw-msg-time', formatTime(msg.createdAt)),
        );
        const bubble = el('div', 'dw-msg-bubble', String(msg.content || '').trim());
        row.append(meta, bubble);
        const imgs = extractImages([msg]);
        if (imgs.length > 0) {
          const thumbs = el('div', 'dw-msg-thumbs');
          for (const img of imgs) {
            const link = el('a', 'dw-msg-thumb-link');
            link.href = img.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            const imgEl = document.createElement('img');
            imgEl.className = 'dw-msg-thumb';
            imgEl.src = img.url;
            imgEl.alt = img.name;
            imgEl.loading = 'lazy';
            link.appendChild(imgEl);
            thumbs.appendChild(link);
          }
          row.appendChild(thumbs);
        }
        feed.appendChild(row);
      }
    }
    pane.appendChild(feed);

    const composer = el('form', 'dw-composer');
    const textarea = document.createElement('textarea');
    textarea.className = 'dw-composer-input';
    textarea.dataset.dwComposerInput = '1';
    textarea.rows = 2;
    textarea.placeholder = '输入文字发给 Agent 对话，或让 StackChan 直接播报…';
    textarea.disabled = Boolean(isBusy);
    composer.appendChild(textarea);

    const toolbar = el('div', 'dw-composer-toolbar');
    const sendBtn = el('button', 'device-action-btn is-primary', '发给 Agent');
    sendBtn.type = 'submit';
    sendBtn.dataset.dwSendTurn = '1';
    sendBtn.disabled = Boolean(isBusy);
    const speakBtn = el('button', 'device-action-btn', '让机器人直接说');
    speakBtn.type = 'button';
    speakBtn.dataset.dwSpeakDirect = '1';
    speakBtn.disabled = Boolean(isBusy);
    speakBtn.addEventListener('click', () => {
      const text = textarea.value.trim();
      if (!text) return;
      textarea.value = '';
      onSpeakText?.(device, text);
    });
    toolbar.append(sendBtn, speakBtn);
    composer.appendChild(toolbar);

    composer.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = textarea.value.trim();
      if (!text) return;
      textarea.value = '';
      onSendMessage?.(device, sessionId, text);
    });
    pane.appendChild(composer);
    return pane;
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
        placeholder: '云端网关地址（如 https://stackchan-gateway.xxx.azurecontainerapps.io）',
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

  function buildVoiceCommandCheatSheet(device) {
    const raw = device?.voiceCommands;
    const layer1 = Array.isArray(raw?.layer1) && raw.layer1.length > 0 ? raw.layer1 : FALLBACK_VOICE_COMMANDS.layer1;
    const layer2 = Array.isArray(raw?.layer2) && raw.layer2.length > 0 ? raw.layer2 : FALLBACK_VOICE_COMMANDS.layer2;
    const box = el('details', 'dw-voice-cheat');
    box.dataset.voiceCommandCheatSheet = '1';
    box.appendChild(el('summary', 'dw-voice-cheat-summary', `语音口令清单（${layer1.length} 项本地快指令 + 自然语言）`));
    const body = el('div', 'dw-voice-cheat-body');
    const appendGroup = (heading, items) => {
      body.appendChild(el('div', 'dw-voice-cheat-group', heading));
      for (const item of items) {
        const row = el('div', 'dw-voice-cheat-row');
        row.appendChild(el('span', 'dw-voice-cheat-title', item.title || item.id));
        const chips = el('div', 'dw-voice-cheat-chips');
        for (const ex of (Array.isArray(item.examples) ? item.examples : [])) {
          chips.appendChild(el('span', 'dw-voice-cheat-chip', ex));
        }
        row.appendChild(chips);
        body.appendChild(row);
      }
    };
    appendGroup('第一层 · 本地快指令（短句 ≤16 字，毫秒响应）', layer1);
    appendGroup('第二层 · 自然语言（交给 Agent + 受限工具）', layer2);
    box.appendChild(body);
    return box;
  }

  function buildRelayModeRow(device, { isBusy = false, onChange = null } = {}) {
    const mode = String(device?.relayMode || '').trim().toLowerCase() === 'cloud' ? 'cloud' : 'lan';
    const preferredHost = mode === 'lan' ? String(device?.preferredRelayHostId || '').trim() : '';
    const relays = Array.isArray(device?.relays) ? device.relays : [];
    const onlineCount = relays.filter((r) => r?.online).length;
    const selectedValue = mode === 'cloud' ? 'cloud' : (preferredHost ? `lan:${preferredHost}` : 'lan');

    const row = el('div', 'device-config-row');
    const select = document.createElement('select');
    select.className = 'device-select';
    select.setAttribute('data-device-relay-mode-select', '');
    select.setAttribute('aria-label', '中继模式');
    select.disabled = Boolean(isBusy);

    const options = [
      ['lan', onlineCount > 0 ? `局域网优先（默认，${onlineCount} 台在线）` : '局域网优先（默认，同网直连）'],
    ];
    const seenHosts = new Set();
    for (const relay of relays) {
      const hostKey = String(relay?.hostId || relay?.relayId || '').trim();
      if (!hostKey || seenHosts.has(hostKey)) continue;
      seenHosts.add(hostKey);
      const labelName = String(relay?.displayName || hostKey).trim();
      const statusTag = relay?.online
        ? (Number(relay?.hardwareCount) > 0 ? '在线 · 已连硬件' : '在线')
        : '离线';
      options.push([`lan:${hostKey}`, `LAN · ${labelName}（${statusTag}）`]);
    }
    if (preferredHost && !seenHosts.has(preferredHost)) {
      options.push([`lan:${preferredHost}`, `LAN · ${preferredHost}（离线）`]);
    }
    options.push(['cloud', '云端中继（备选，跨网兜底）']);

    for (const [val, label] of options) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (val === selectedValue) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      if (select.value === 'cloud') {
        onChange?.('cloud', '');
      } else if (select.value.startsWith('lan:')) {
        onChange?.('lan', select.value.slice(4));
      } else {
        onChange?.('lan', '');
      }
    });
    row.append(el('span', 'device-config-label', '中继'), select);
    return row;
  }

  function buildVolumeRow(device, { isBusy = false, onChange = null } = {}) {
    const rawVol = device?.volume;
    const curVol = (typeof rawVol === 'number' && Number.isFinite(rawVol))
      ? Math.max(0, Math.min(100, Math.round(rawVol)))
      : 70;
    const row = el('div', 'device-config-row');
    const val = el('span', 'device-volume-value', `${curVol}%`);
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '5';
    slider.value = String(curVol);
    slider.className = 'device-volume-slider';
    slider.setAttribute('data-device-volume-slider', '');
    slider.setAttribute('aria-label', '扬声器音量');
    slider.disabled = Boolean(isBusy);
    slider.addEventListener('input', () => { val.textContent = `${slider.value}%`; });
    slider.addEventListener('change', () => {
      const nextVol = Math.max(0, Math.min(100, Math.round(Number(slider.value) || 0)));
      device.volume = nextVol;
      onChange?.(nextVol);
    });
    row.append(el('span', 'device-config-label', '音量'), slider, val);
    return row;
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
    const isCamera = isCameraDevice(d);
    const presence = getDevicePresence(d);
    const hwCount = getHardwareCount(d);
    const sidebar = presence === 'offline' ? (en ? 'Offline' : '离线')
      : (presence === 'ready' ? (en ? 'Standby' : '待命')
        : (presence === 'standby' ? (en ? 'Idle' : '未连接')
          : (isCamera ? (en ? 'Online' : '在线') : (hwCount > 1 ? (en ? `${hwCount} active` : `${hwCount} 台对话中`) : (en ? 'Active' : '对话中')))));
    const badge = presence === 'online' ? (isCamera ? '在线' : '对话中') : (presence === 'ready' ? '待命' : (presence === 'standby' ? '未连接' : '离线'));
    const hardware = isCamera
      ? (hwCount > 0 ? '已连摄像头' : '未连摄像头')
      : (hwCount > 0 ? `已连 ${hwCount} 台 StackChan` : (presence === 'ready' ? '局域网在线（唤醒秒连）' : (d?.online && d?.hardwareReachable === false ? '未连硬件（局域网离线）' : '未连硬件')));
    return { presence, hwCount, sidebar, badge, hardware, title: presence === 'online' ? '' : formatLastSeenTitle(d, en) };
  }

  window.DeviceWorkspaceUi = {
    renderLivePane,
    loadSessionFeed,
    clearCache,
    buildOnboardingSection,
    buildVoiceCommandCheatSheet,
    buildRelayModeRow,
    buildVolumeRow,
    getHardwareCount,
    getDevicePresence,
    getPresenceLabels,
    buildStackChanSetupPrompt,
    buildCameraSetupPrompt,
  };
})();

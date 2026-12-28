(() => {
  'use strict';

  const FIELD_LABELS = {
    key: 'Key', region: 'Region', defaultVoice: '默认音色', defaultLanguage: '默认语言',
    realtimeApiKey: 'API Key（新版控制台统一密钥）', realtimeModel: '流式 ASR 模型',
    realtimeEndpoint: '流式 ASR 地址（可选）',
    appId: 'App ID（旧版控制台）', token: 'Access Token（旧版控制台）', cluster: 'Cluster（旧版）', asrResourceId: 'ASR Resource ID（可选）',
    apiKey: 'API Key', baseUrl: 'Base URL', note: '备注',
  };
  const PLACEHOLDERS = {
    region: '如 eastasia', defaultVoice: '如 zh-CN-XiaoxiaoNeural', defaultLanguage: '如 zh-CN',
    realtimeApiKey: '输入豆包语音 API Key（单 Key 同时驱动 TTS 与流式 ASR）',
    realtimeEndpoint: '留空使用官方默认 wss://openspeech.bytedance.com/...',
    appId: '旧版控制台 App ID（仅旧版必填）', cluster: '默认 volcano_tts',
    asrResourceId: '默认 volc.bigasr.auc_turbo', baseUrl: 'https://api.deepseek.com',
  };
  const VOLCENGINE_VOICES = [
    { value: '', label: '默认（灿灿 · 温暖自然 · 女）' },
    { value: 'zh_female_cancan_mars_bigtts', label: '灿灿（温暖自然 · 女）' },
    { value: 'zh_female_shuangkuaisisi_moon_bigtts', label: '爽快思思（活泼爽朗 · 女）' },
    { value: 'zh_male_aojiaobazong_moon_bigtts', label: '傲娇霸总（磁性低沉 · 男）' },
    { value: 'zh_male_shaonianzixin_moon_bigtts', label: '少年梓辛（清澈少年 · 男）' },
    { value: 'zh_female_linjia_mars_bigtts', label: '邻家女孩（亲切自然 · 女）' },
    { value: 'zh_male_wennuanahu_moon_bigtts', label: '温暖阿虎（沉稳温暖 · 男）' },
    { value: 'zh_female_vv_uranus_bigtts', label: 'Vivi 2.0（自然双语 · 女）' },
  ];
  const VOLCENGINE_REALTIME_MODELS = [
    { value: '', label: '默认（seed-asr-realtime-2.0 · ¥1/小时）' },
    { value: 'seed-asr-realtime-2.0', label: 'seed-asr-realtime-2.0（标准转写 · ¥1/小时）' },
    { value: 'seed-asr-realtime-2.5-261225', label: 'seed-asr-realtime-2.5-261225（支持智能整理）' },
  ];
  const BUILT_IN = {
    azure_speech: {
      label: 'Azure Speech (TTS / STT)',
      fields: ['key', 'region', 'defaultVoice', 'defaultLanguage'],
      secret: ['key'],
      foldWorkerFetch: true,
    },
    volcengine_speech: {
      label: '火山豆包语音 (TTS / ASR)',
      fields: ['realtimeApiKey', 'defaultVoice', 'realtimeModel', 'appId', 'token', 'cluster', 'asrResourceId', 'realtimeEndpoint'],
      advancedFields: ['appId', 'token', 'cluster', 'asrResourceId', 'realtimeEndpoint'],
      secret: ['realtimeApiKey', 'token'],
      anySecret: true,
      foldWorkerFetch: true,
      selectOptions: {
        defaultVoice: VOLCENGINE_VOICES,
        realtimeModel: VOLCENGINE_REALTIME_MODELS,
      },
    },
    deepseek: { label: 'DeepSeek API', fields: ['apiKey', 'baseUrl'], secret: ['apiKey'] },
  };

  const feedbackByKey = new Map();
  let lastKeys = [];
  let lastHosts = [];
  let inFlight = null;

  function normalizeHosts(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set(), out = [];
    for (const h of raw) {
      const hostId = String(h?.hostId || h?.id || '').trim();
      if (!hostId || seen.has(hostId)) continue;
      seen.add(hostId);
      const label = String(h?.displayName || h?.alias || '').trim();
      out.push({ hostId, label: label && label !== hostId ? `${label} (${hostId})` : hostId, online: Boolean(h?.online) });
    }
    return out;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const getPanel = () => document.getElementById('capability-vault-panel');
  const getNavLinks = () => [...document.querySelectorAll('a[href="#capability-vault-panel"]')];

  function setVisible(visible) {
    const panel = getPanel();
    if (panel) panel.classList.toggle('hidden', !visible);
    for (const link of getNavLinks()) link.classList.toggle('hidden', !visible);
  }

  function resolveFieldSpecs(item) {
    const tpl = BUILT_IN[item.keyId];
    const secretSet = new Set(Array.isArray(item.secretFields) ? item.secretFields : (tpl?.secret || []));
    const names = [];
    const seen = new Set();
    const sources = [
      ...(tpl?.fields || []),
      ...Object.keys(item.fields || {}),
      ...Object.keys(item.maskedFields || {}),
      ...secretSet,
    ];
    for (const name of sources) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    if (names.length === 0) { names.push('apiKey'); secretSet.add('apiKey'); }
    const advancedSet = new Set(Array.isArray(tpl?.advancedFields) ? tpl.advancedFields : []);
    const selectMap = tpl?.selectOptions || {};
    return names.map((name) => ({
      name,
      label: FIELD_LABELS[name] || name,
      secret: secretSet.has(name),
      advanced: advancedSet.has(name),
      options: Array.isArray(selectMap[name]) ? selectMap[name] : null,
      placeholder: PLACEHOLDERS[name] || '',
    }));
  }

  function getFieldVal(item, name, secret) {
    if (secret && item.maskedFields && typeof item.maskedFields[name] === 'string') return item.maskedFields[name];
    if (item.fields && typeof item.fields[name] === 'string') return item.fields[name];
    return '';
  }

  async function mutateKey(keyId, method, payload, feedbackEl, buttons, okText) {
    for (const b of buttons) b.disabled = true;
    feedbackEl.className = 'cv-feedback';
    feedbackEl.textContent = method === 'DELETE' ? '正在清除…' : '正在加密保存…';
    try {
      const opts = { method, credentials: 'same-origin' };
      if (payload !== undefined) {
        opts.headers = { 'Content-Type': 'application/json' };
        opts.body = JSON.stringify(payload);
      }
      const res = await fetch(`/api/capabilities/keys/${encodeURIComponent(keyId)}`, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || data.message || `操作失败（HTTP ${res.status}）`;
        feedbackByKey.set(keyId, { text: msg, kind: 'error' });
        feedbackEl.className = 'cv-feedback is-error';
        feedbackEl.textContent = msg;
        return;
      }
      feedbackByKey.set(keyId, { text: okText, kind: 'ok' });
      await refresh();
    } catch (err) {
      const msg = err?.message || '网络错误，请稍后重试';
      feedbackByKey.set(keyId, { text: msg, kind: 'error' });
      feedbackEl.className = 'cv-feedback is-error';
      feedbackEl.textContent = msg;
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  }

  let activeAzureFlow = null;
  let azurePollTimer = null;

  function stopAzureFlow() {
    if (azurePollTimer) { clearTimeout(azurePollTimer); azurePollTimer = null; }
    activeAzureFlow = null;
  }

  function isSafeAzureLoginUrl(url) {
    try {
      const u = new URL(String(url || '').trim());
      return u.protocol === 'https:' && (u.hostname === 'microsoft.com' || u.hostname === 'www.microsoft.com' || u.hostname === 'login.microsoftonline.com');
    } catch { return false; }
  }

  function renderAzureDeviceFlowBox(box, feedbackEl) {
    box.replaceChildren();
    if (!activeAzureFlow) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');

    if (activeAzureFlow.stage === 'select_resource' && Array.isArray(activeAzureFlow.resources)) {
      box.append(el('p', 'cv-device-hint', '检测到多个 Azure Speech 资源，请选择要导入到 Hub Vault 的资源：'));
      const list = el('div', 'cv-device-resources');
      for (const res of activeAzureFlow.resources) {
        const pickBtn = el('button', 'cv-btn cv-btn-secondary', `${res.name} (${res.location} · ${res.subscriptionName})`);
        pickBtn.type = 'button';
        pickBtn.dataset.cvAzureResource = res.id;
        pickBtn.addEventListener('click', async () => {
          pickBtn.disabled = true;
          feedbackEl.className = 'cv-feedback';
          feedbackEl.textContent = `正在导入 ${res.name} 密钥…`;
          try {
            const resp = await fetch('/api/capabilities/azure-speech/import', {
              method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ flowId: activeAzureFlow.flowId, resourceId: res.id }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.ok) {
              feedbackEl.className = 'cv-feedback is-error';
              feedbackEl.textContent = data.error || `导入失败（HTTP ${resp.status}）`;
              stopAzureFlow();
              renderAzureDeviceFlowBox(box, feedbackEl);
              return;
            }
            stopAzureFlow();
            feedbackByKey.set('azure_speech', { text: `已自动导入 Azure Speech Key（${res.name} · ${res.location}）`, kind: 'ok' });
            await refresh();
          } catch {
            feedbackEl.className = 'cv-feedback is-error';
            feedbackEl.textContent = '网络错误，导入失败';
            pickBtn.disabled = false;
          }
        });
        list.append(pickBtn);
      }
      const cancelBtn = el('button', 'cv-btn', '取消');
      cancelBtn.type = 'button';
      cancelBtn.addEventListener('click', () => { stopAzureFlow(); renderAzureDeviceFlowBox(box, feedbackEl); });
      box.append(list, cancelBtn);
      return;
    }

    const codeRow = el('div', 'cv-device-code-row');
    codeRow.append(el('span', 'cv-device-code', activeAzureFlow.userCode || ''));
    const copyBtn = el('button', 'cv-btn', '复制代码');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      const ok = await copyTextSafe(activeAzureFlow.userCode || '');
      feedbackEl.className = `cv-feedback ${ok ? 'is-ok' : 'is-error'}`;
      feedbackEl.textContent = ok ? '已复制设备码，请在 Azure 页面粘贴完成登录' : '复制失败';
    });
    codeRow.append(copyBtn);
    if (isSafeAzureLoginUrl(activeAzureFlow.verificationUri)) {
      const link = el('a', 'cv-btn cv-btn-primary cv-link-btn', '前往 Azure 登录 ↗');
      link.href = activeAzureFlow.verificationUri;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      codeRow.append(link);
    }
    const cancelBtn = el('button', 'cv-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      stopAzureFlow();
      renderAzureDeviceFlowBox(box, feedbackEl);
      feedbackEl.className = 'cv-feedback';
      feedbackEl.textContent = '已取消 Azure 登录';
    });
    codeRow.append(cancelBtn);
    box.append(
      el('p', 'cv-device-hint', 'Hub 云端一次登录自动拉取 Speech Key（加密入库后立即丢弃登录令牌，不依赖任何宿主机）：'),
      codeRow,
    );
  }

  function getLiveAzureDom() {
    const card = getPanel()?.querySelector('.cv-card[data-key-id="azure_speech"]');
    return {
      box: card?.querySelector('[data-cv-azure-flow]') || null,
      feedbackEl: card?.querySelector('.cv-feedback') || null,
    };
  }

  function scheduleAzurePoll(flowId, intervalSec) {
    if (azurePollTimer) clearTimeout(azurePollTimer);
    azurePollTimer = setTimeout(async () => {
      if (!activeAzureFlow || activeAzureFlow.flowId !== flowId) return;
      const { box, feedbackEl } = getLiveAzureDom();
      if (activeAzureFlow.expiresAt && Date.now() >= activeAzureFlow.expiresAt) {
        stopAzureFlow();
        if (box && feedbackEl) renderAzureDeviceFlowBox(box, feedbackEl);
        if (feedbackEl) { feedbackEl.className = 'cv-feedback is-error'; feedbackEl.textContent = '设备码已过期，请重新发起登录。'; }
        return;
      }
      try {
        const resp = await fetch('/api/capabilities/azure-speech/poll', {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flowId }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!activeAzureFlow || activeAzureFlow.flowId !== flowId) return;
        const live = getLiveAzureDom();
        if (!resp.ok || !data.ok) {
          stopAzureFlow();
          if (live.box && live.feedbackEl) renderAzureDeviceFlowBox(live.box, live.feedbackEl);
          if (live.feedbackEl) { live.feedbackEl.className = 'cv-feedback is-error'; live.feedbackEl.textContent = data.error || `Azure 登录失败（HTTP ${resp.status}）`; }
          return;
        }
        activeAzureFlow.errorCount = 0;
        if (data.status === 'pending') {
          if (data.flowId) activeAzureFlow.flowId = data.flowId;
          scheduleAzurePoll(activeAzureFlow.flowId, Math.max(3, Number(data.interval) || intervalSec));
          return;
        }
        if (data.status === 'imported') {
          stopAzureFlow();
          const info = data.resource ? `${data.resource.name} · ${data.resource.location}` : 'Azure Speech';
          feedbackByKey.set('azure_speech', { text: `已自动导入 Azure Speech Key（${info}）`, kind: 'ok' });
          await refresh();
          return;
        }
        if (data.status === 'select_resource') {
          activeAzureFlow = { ...activeAzureFlow, flowId: data.flowId || activeAzureFlow.flowId, stage: 'select_resource', resources: data.resources || [] };
          if (live.box && live.feedbackEl) renderAzureDeviceFlowBox(live.box, live.feedbackEl);
          return;
        }
        stopAzureFlow();
        if (live.box && live.feedbackEl) renderAzureDeviceFlowBox(live.box, live.feedbackEl);
        if (live.feedbackEl) { live.feedbackEl.className = 'cv-feedback is-error'; live.feedbackEl.textContent = data.error || '未找到可用的 Azure Speech 资源'; }
      } catch {
        if (!activeAzureFlow || activeAzureFlow.flowId !== flowId) return;
        activeAzureFlow.errorCount = (activeAzureFlow.errorCount || 0) + 1;
        if (activeAzureFlow.errorCount >= 5) {
          stopAzureFlow();
          const live = getLiveAzureDom();
          if (live.box && live.feedbackEl) renderAzureDeviceFlowBox(live.box, live.feedbackEl);
          if (live.feedbackEl) { live.feedbackEl.className = 'cv-feedback is-error'; live.feedbackEl.textContent = '网络持续中断，已停止轮询，请重试。'; }
          return;
        }
        scheduleAzurePoll(flowId, Math.min(15, intervalSec + 2));
      }
    }, Math.max(3, Number(intervalSec) || 5) * 1000);
  }

  async function copyTextSafe(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fallback below */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.className = 'sr-only';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return true;
    } catch { return false; }
  }

  function buildCard(item) {
    const keyId = String(item.keyId || '').trim();
    const configured = Boolean(item.configured);
    const source = item.source || (configured ? 'vault' : 'none');
    const hasVaultOverride = item.hasVaultOverride !== undefined ? Boolean(item.hasVaultOverride) : (source === 'vault');
    const specs = resolveFieldSpecs(item);
    const card = el('article', 'cv-card');
    card.dataset.keyId = keyId;
    card.dataset.cvSource = source;

    const badgeText = source === 'env' ? '已生效（环境变量）' : (configured ? '已配置' : '未配置');
    const head = el('div', 'cv-card-head');
    head.append(
      el('h5', 'cv-card-title', item.label || BUILT_IN[keyId]?.label || keyId),
      el('span', `cv-badge${configured ? ' is-configured' : ''}`, badgeText),
    );
    card.append(head);

    if (configured) {
      const hints = specs
        .filter((s) => s.secret || s.name === 'region')
        .map((s) => { const v = getFieldVal(item, s.name, s.secret); return v ? `${s.label}: ${v}` : ''; })
        .filter(Boolean);
      if (hints.length > 0) card.append(el('p', 'cv-masked-hint', hints.join(' · ')));
    }

    const prev = feedbackByKey.get(keyId);
    const feedbackEl = el('p', `cv-feedback${prev ? ` is-${prev.kind}` : ''}`, prev ? prev.text : '');
    feedbackEl.setAttribute('role', 'status');

    if (keyId === 'azure_speech') {
      const authBar = el('div', 'cv-auth-bar');
      const importBtn = el('button', 'cv-btn cv-btn-secondary', '登录 Azure 自动获取 Key');
      importBtn.type = 'button';
      importBtn.dataset.cvAzureImport = 'true';
      const flowBox = el('div', 'cv-device-flow hidden');
      flowBox.dataset.cvAzureFlow = 'true';
      importBtn.addEventListener('click', async () => {
        stopAzureFlow();
        renderAzureDeviceFlowBox(flowBox, feedbackEl);
        importBtn.disabled = true;
        feedbackEl.className = 'cv-feedback';
        feedbackEl.textContent = '正在向 Microsoft Entra ID 申请设备码…';
        try {
          const resp = await fetch('/api/capabilities/azure-speech/device-code', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok || !data.flowId) {
            feedbackEl.className = 'cv-feedback is-error';
            feedbackEl.textContent = data.error || `申请设备码失败（HTTP ${resp.status}）`;
            return;
          }
          activeAzureFlow = {
            stage: 'code_ready',
            flowId: data.flowId,
            userCode: data.userCode,
            verificationUri: data.verificationUri,
            expiresAt: Date.now() + Math.max(60, Number(data.expiresIn) || 900) * 1000,
            errorCount: 0,
          };
          renderAzureDeviceFlowBox(flowBox, feedbackEl);
          feedbackEl.className = 'cv-feedback';
          feedbackEl.textContent = '请在浏览器输入上方设备码完成 Azure 登录，Hub 将自动拉取并加密保存 Speech Key…';
          scheduleAzurePoll(data.flowId, data.interval || 5);
        } catch {
          feedbackEl.className = 'cv-feedback is-error';
          feedbackEl.textContent = '网络错误，未能发起 Azure 登录';
        } finally {
          importBtn.disabled = false;
        }
      });
      authBar.append(importBtn);
      card.append(authBar, flowBox);
      if (activeAzureFlow) renderAzureDeviceFlowBox(flowBox, feedbackEl);
    } else if (keyId === 'volcengine_speech') {
      const authBar = el('div', 'cv-auth-bar');
      const consoleLink = el('a', 'cv-btn cv-btn-secondary cv-link-btn', '前往火山豆包语音控制台获取 API Key ↗');
      consoleLink.href = 'https://console.volcengine.com/speech/new/setting/apikeys';
      consoleLink.target = '_blank';
      consoleLink.rel = 'noopener noreferrer';
      authBar.append(consoleLink);
      card.append(authBar);
    }

    const tpl = BUILT_IN[keyId] || {};
    const form = el('form', 'cv-form');
    const fieldInputs = [];
    const primarySpecs = specs.filter((s) => !s.advanced);
    const advancedSpecs = specs.filter((s) => s.advanced);

    const buildFieldNode = (spec) => {
      const fieldWrap = el('label', 'cv-field');
      fieldWrap.append(el('span', 'cv-label', spec.label));
      let input;
      if (spec.options) {
        input = el('select', 'cv-input cv-select');
        input.dataset.fieldName = spec.name;
        const currentVal = getFieldVal(item, spec.name, false);
        const hasMatch = spec.options.some((opt) => opt.value === currentVal);
        for (const opt of spec.options) {
          const optEl = document.createElement('option');
          optEl.value = opt.value;
          optEl.textContent = opt.label;
          input.append(optEl);
        }
        if (currentVal && !hasMatch) {
          const customOpt = document.createElement('option');
          customOpt.value = currentVal;
          customOpt.textContent = `当前自定义：${currentVal}`;
          input.append(customOpt);
        }
        input.value = currentVal;
      } else {
        input = el('input', 'cv-input');
        input.dataset.fieldName = spec.name;
        if (spec.secret) {
          input.type = 'password';
          input.autocomplete = 'new-password';
          const masked = hasVaultOverride ? getFieldVal(item, spec.name, true) : '';
          input.placeholder = masked
            ? `已保存：${masked}（留空保留原值）`
            : (source === 'env' ? '当前由环境变量生效；如需覆盖请填入完整密钥' : (spec.placeholder || '输入密钥'));
        } else {
          input.type = 'text';
          input.autocomplete = 'off';
          input.value = getFieldVal(item, spec.name, false);
          if (spec.placeholder) input.placeholder = spec.placeholder;
        }
      }
      fieldInputs.push({ spec, input, initial: input.value });
      fieldWrap.append(input);
      return fieldWrap;
    };

    for (const spec of primarySpecs) form.append(buildFieldNode(spec));

    const allowLabel = el('label', 'cv-checkbox-label');
    const allowCheckbox = el('input', 'cv-checkbox');
    allowCheckbox.type = 'checkbox';
    allowCheckbox.checked = Boolean(item.allowWorkerFetch);
    allowCheckbox.dataset.cvAllowWorker = 'true';
    allowLabel.append(allowCheckbox, el('span', '', '允许宿主机 Worker 按需拉取'));

    const savedSet = new Set(Array.isArray(item.allowedHosts) ? item.allowedHosts.map((s) => String(s || '').trim()).filter(Boolean) : []);
    const hostOptions = lastHosts.slice();
    for (const savedId of savedSet) {
      if (!hostOptions.some((h) => h.hostId === savedId)) {
        hostOptions.push({ hostId: savedId, label: savedId, online: false });
      }
    }

    const hostsPicker = el('div', `cv-hosts-picker${allowCheckbox.checked ? '' : ' hidden'}`);
    hostsPicker.dataset.cvAllowedHosts = 'true';
    hostsPicker.append(el('span', 'cv-label', '允许拉取的宿主机（多选，至少勾选一台）'));
    const hostCheckboxes = [];
    if (hostOptions.length === 0) {
      hostsPicker.append(el('p', 'cv-hosts-empty', '暂无已注册宿主机'));
    } else {
      const grid = el('div', 'cv-hosts-grid');
      for (const host of hostOptions) {
        const opt = el('label', `cv-host-option${host.online ? ' is-online' : ''}`);
        const cb = el('input', 'cv-checkbox');
        cb.type = 'checkbox';
        cb.value = host.hostId;
        cb.dataset.cvHostId = host.hostId;
        cb.checked = savedSet.has(host.hostId);
        hostCheckboxes.push(cb);
        const dot = el('span', 'cv-host-dot');
        dot.setAttribute('aria-hidden', 'true');
        opt.append(cb, dot, el('span', 'cv-host-name', host.label));
        grid.append(opt);
      }
      hostsPicker.append(grid);
    }
    allowCheckbox.addEventListener('change', () => {
      hostsPicker.classList.toggle('hidden', !allowCheckbox.checked);
    });

    if (advancedSpecs.length > 0 || tpl.foldWorkerFetch) {
      const advFold = el('details', 'cv-advanced-fold');
      advFold.dataset.cvAdvancedFold = 'true';
      const summaryLabel = advancedSpecs.length > 0
        ? '高级 / 旧版兼容与宿主机拉取权限（可选）'
        : '高级：宿主机 Worker 拉取权限（可选）';
      advFold.append(el('summary', 'cv-manual-summary', summaryLabel));
      const advBody = el('div', 'cv-advanced-body');
      for (const spec of advancedSpecs) advBody.append(buildFieldNode(spec));
      advBody.append(allowLabel, hostsPicker);
      advFold.append(advBody);
      form.append(advFold);
    } else {
      form.append(allowLabel, hostsPicker);
    }

    const actions = el('div', 'cv-actions');
    const saveBtn = el('button', 'cv-btn cv-btn-primary', '保存');
    saveBtn.type = 'submit';
    const buttons = [saveBtn];
    actions.append(saveBtn);
    if (hasVaultOverride) {
      const clearBtn = el('button', 'cv-btn cv-btn-danger', '清除');
      clearBtn.type = 'button';
      buttons.push(clearBtn);
      actions.append(clearBtn);
      clearBtn.addEventListener('click', () => mutateKey(keyId, 'DELETE', undefined, feedbackEl, buttons, '已清除密钥配置'));
    }
    form.append(actions);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const fields = {};
      let missingSecret = false;
      let providedSecretCount = 0;
      let totalSecretCount = 0;
      for (const { spec, input, initial } of fieldInputs) {
        const val = input.value.trim();
        if (spec.secret) {
          totalSecretCount += 1;
          if (val) {
            fields[spec.name] = val;
            providedSecretCount += 1;
          } else if (!hasVaultOverride && !tpl.anySecret) {
            missingSecret = true;
          }
        } else if (val || initial) {
          fields[spec.name] = val;
        }
      }
      if (tpl.anySecret && totalSecretCount > 0 && providedSecretCount === 0 && !hasVaultOverride) {
        missingSecret = true;
      }
      if (missingSecret) {
        feedbackEl.className = 'cv-feedback is-error';
        feedbackEl.textContent = source === 'env'
          ? '覆盖环境变量并写入密钥库时，请填写完整密钥'
          : '请填写完整密钥后再保存';
        return;
      }
      const allowedHosts = hostCheckboxes.filter((cb) => cb.checked).map((cb) => cb.value);
      mutateKey(
        keyId,
        'PUT',
        { fields, allowWorkerFetch: allowCheckbox.checked, allowedHosts },
        feedbackEl,
        buttons,
        '已加密保存并即时生效',
      );
    });

    if (source === 'env') {
      const fold = el('details', 'cv-manual-fold');
      fold.append(el('summary', 'cv-manual-summary', '高级：手动覆盖密钥或授权宿主机拉取'), form);
      card.append(fold, feedbackEl);
    } else {
      form.append(feedbackEl);
      card.append(form);
    }
    return card;
  }

  function render(keys = lastKeys) {
    const panel = getPanel();
    if (!panel) return;
    lastKeys = Array.isArray(keys) ? keys : [];
    const head = el('div', 'cv-head');
    head.append(
      el('h4', 'cv-title', '云能力密钥（加密存储 · 只写不读）'),
      el('p', 'cv-desc', '密钥在 Hub 端加密落盘，用于 Hub Speech 热读取与可选的宿主机 Worker 按需拉取，浏览器端绝不回显明文。'),
    );
    const list = el('div', 'cv-list');
    for (const item of lastKeys) {
      if (item && item.keyId) list.append(buildCard(item));
    }
    panel.replaceChildren(head, list);
  }

  async function refresh() {
    if (window.uxFixture?.state?.member && window.uxFixture.state.member.role !== 'owner') {
      setVisible(false);
      return null;
    }
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const [res, hostsRes] = await Promise.all([
          fetch('/api/capabilities/keys', { credentials: 'same-origin' }),
          fetch('/api/hosts', { credentials: 'same-origin' }).catch(() => null),
        ]);
        if (res.status === 401 || res.status === 403 || !res.ok) {
          if (res.status === 401 || res.status === 403) setVisible(false);
          return null;
        }
        const data = await res.json().catch(() => null);
        if (!data || !Array.isArray(data.keys)) { setVisible(false); return null; }
        if (hostsRes && hostsRes.ok) {
          const hostsData = await hostsRes.json().catch(() => null);
          const remoteHosts = normalizeHosts(Array.isArray(hostsData) ? hostsData : hostsData?.hosts);
          if (remoteHosts.length > 0) lastHosts = remoteHosts;
        }
        if (lastHosts.length === 0 && Array.isArray(window.uxFixture?.state?.hosts)) {
          lastHosts = normalizeHosts(window.uxFixture.state.hosts);
        }
        setVisible(true);
        render(data.keys);
        return data.keys;
      } catch {
        return null;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function bindObservers() {
    for (const id of ['admin-modal', 'settings-modal']) {
      const modal = document.getElementById(id);
      if (!modal) continue;
      new MutationObserver(() => {
        if (modal.classList.contains('hidden')) stopAzureFlow();
        else refresh();
      }).observe(modal, { attributes: true, attributeFilter: ['class'] });
    }
    for (const id of ['devices-btn', 'settings-btn', 'tab-btn-auth']) {
      document.getElementById(id)?.addEventListener('click', () => setTimeout(() => refresh(), 0));
    }
    for (const link of getNavLinks()) {
      link.addEventListener('click', (event) => {
        event.preventDefault();
        const panel = getPanel();
        if (panel && !panel.classList.contains('hidden')) {
          panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
          panel.focus();
        }
      });
    }
  }

  window.CapabilityVaultUi = { refresh, render };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindObservers, { once: true });
  else bindObservers();
})();

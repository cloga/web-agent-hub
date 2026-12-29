(() => {
  'use strict';

  const FIELD_LABELS = {
    key: 'Key', region: 'Region', defaultVoice: '默认音色', defaultLanguage: '默认语言',
    realtimeModel: '流式 ASR 模型', realtimeEndpoint: '流式 ASR 地址（可选）',
    accessKeyId: 'AccessKey ID (AK)', secretAccessKey: 'SecretAccessKey (SK)', dailyBudget: '日预算告警阈值（CNY，可选）',
    apiKey: 'API Key', baseUrl: 'Base URL', note: '备注',
  };
  const PLACEHOLDERS = {
    region: '如 eastasia', defaultVoice: '如 zh-CN-XiaoxiaoNeural', defaultLanguage: '如 zh-CN',
    apiKey: '输入 API Key', accessKeyId: '如 AKLT...', secretAccessKey: '输入 SecretAccessKey', dailyBudget: '如 20',
    realtimeEndpoint: '留空使用官方默认 wss://openspeech.bytedance.com/...', baseUrl: 'https://api.deepseek.com',
  };
  const VALIDATED_KEYS = new Set(['azure_speech', 'volcengine_speech', 'volcengine_billing']);
  const CHECK_LABELS = { sts: 'Azure STS 鉴权', realtimeAsr: '实时 ASR', tts: '语音合成 TTS', billingApi: '费用中心 OpenAPI' };
  const VOLCENGINE_VOICES = [
    { value: '', label: '默认（团子 3.0 · 双向流式 · 甜美自然 · 女）' },
    { value: 'multi_female_tuanzi_v3_uranus_bigtts', label: '团子 3.0（双向流式 · 甜美自然 · 女）' },
    { value: 'multi_female_wenrouxiaoya_v3_uranus_bigtts', label: '温柔小雅 3.0（双向流式 · 温柔亲切 · 女）' },
    { value: 'multi_female_wenroushunv_v3_uranus_bigtts', label: '温柔淑女 3.0（双向流式 · 知性大方 · 女）' },
    { value: 'multi_male_taocheng_v3_uranus_bigtts', label: '小天 3.0（双向流式 · 清朗自然 · 男）' },
    { value: 'multi_male_yangguangqingnian_v3_uranus_bigtts', label: '阳光青年 3.0（双向流式 · 阳光活力 · 男）' },
    { value: 'multi_female_chunribu_v3_uranus_bigtts', label: '春日部姐姐 3.0（双向流式 · 活泼陪聊 · 女）' },
    { value: 'multi_male_kailangdidi_v3_uranus_bigtts', label: '开朗弟弟 3.0（双向流式 · 开朗少年 · 男）' },
    { value: 'multi_male_jamie_v3_uranus_bigtts', label: 'Jamie 3.0（双向流式 · 美式英语 · 男）' },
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
    },
    volcengine_speech: {
      label: '火山豆包语音 (TTS / ASR)',
      fields: ['apiKey', 'defaultVoice', 'realtimeModel', 'realtimeEndpoint'],
      advancedFields: ['realtimeEndpoint'],
      ignoredFields: ['asrResourceId'],
      secret: ['apiKey'],
      selectOptions: {
        defaultVoice: VOLCENGINE_VOICES,
        realtimeModel: VOLCENGINE_REALTIME_MODELS,
      },
    },
    volcengine_billing: { label: '火山引擎费用 (Billing OpenAPI)', fields: ['accessKeyId', 'secretAccessKey', 'dailyBudget'], secret: ['secretAccessKey'] },
    deepseek: { label: 'DeepSeek API', fields: ['apiKey', 'baseUrl'], secret: ['apiKey'] },
  };

  const feedbackByKey = new Map();
  let lastKeys = [];
  let inFlight = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const getPanel = () => document.getElementById('capability-vault-panel');
  const getSubtabBtn = () => document.getElementById('auth-subtab-vault');

  function setVisible(visible) {
    const panel = getPanel();
    if (panel) panel.classList.toggle('hidden', !visible);
    const tabBtn = getSubtabBtn();
    if (tabBtn) {
      const wasActive = tabBtn.classList.contains('active');
      tabBtn.classList.toggle('hidden', !visible);
      if (!visible && wasActive) {
        document.getElementById('auth-subtab-copilot')?.click();
      }
    }
  }

  function resolveFieldSpecs(item) {
    const tpl = BUILT_IN[item.keyId];
    const secretSet = new Set(Array.isArray(item.secretFields) ? item.secretFields : (tpl?.secret || []));
    const ignoredSet = new Set(Array.isArray(tpl?.ignoredFields) ? tpl.ignoredFields : []);
    const names = [];
    const seen = new Set();
    const sources = [
      ...(tpl?.fields || []),
      ...Object.keys(item.fields || {}),
      ...Object.keys(item.maskedFields || {}),
      ...secretSet,
    ];
    for (const name of sources) {
      if (!name || seen.has(name) || ignoredSet.has(name)) continue;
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

  function renderFeedback(feedbackEl, info) {
    if (!feedbackEl) return;
    feedbackEl.replaceChildren();
    const kind = info?.kind || '';
    feedbackEl.className = `cv-feedback${kind ? ` is-${kind}` : ''}`;
    if (!info || (!info.text && !info.checks)) return;
    if (info.text) feedbackEl.append(el('div', 'cv-feedback-text', info.text));
    if (info.checks && typeof info.checks === 'object') {
      const list = el('ul', 'cv-check-list');
      for (const [checkKey, detail] of Object.entries(info.checks)) {
        if (!detail || typeof detail !== 'object') continue;
        const label = CHECK_LABELS[checkKey] || checkKey;
        const ok = Boolean(detail.ok);
        const codeText = detail.code ? ` [${detail.code}]` : (!ok && detail.status ? ` [HTTP ${detail.status}]` : '');
        const msgText = String(detail.message || (ok ? '校验通过' : '校验失败')).trim();
        list.append(el('li', `cv-check-item ${ok ? 'is-ok' : 'is-fail'}`, `${label}：${ok ? '✓ ' : '✗ '}${msgText}${codeText}`));
      }
      if (list.childNodes.length > 0) feedbackEl.append(list);
    }
    if (info.preservedNote) {
      feedbackEl.append(el('div', 'cv-feedback-note', '原有密钥未被覆盖'));
    }
  }

  function renderCapabilitySummary(wrap, keyId, verified, configured) {
    if (!wrap) return;
    wrap.replaceChildren();
    const hasVerified = Boolean(verified && typeof verified === 'object');
    if (!VALIDATED_KEYS.has(keyId) && !hasVerified) {
      wrap.classList.add('hidden');
      return;
    }
    const list = el('div', 'cv-cap-list');
    const failDetails = [];
    if (keyId === 'azure_speech') {
      if (hasVerified) {
        const sts = verified.checks?.sts;
        const ok = typeof sts?.ok === 'boolean' ? sts.ok : Boolean(verified.ok);
        const code = sts?.code || (sts?.status ? `HTTP ${sts.status}` : '');
        const pill = el('span', `cv-cap-pill ${ok ? 'cv-cap-ok' : 'cv-cap-fail'}`, ok ? 'STS / ASR / TTS ✓' : `STS / ASR / TTS ✗${code ? ` ${code}` : ''}`);
        pill.dataset.cvCap = 'sts';
        if (sts?.region) pill.title = `Region: ${sts.region}`;
        list.append(pill);
        if (!ok && sts?.message) failDetails.push(`Azure Speech 不可用：${sts.message}`);
      } else if (configured) {
        const pill = el('span', 'cv-cap-pill', '未验真');
        pill.dataset.cvCap = 'unverified';
        list.append(pill);
      }
    } else if (keyId === 'volcengine_speech') {
      if (hasVerified) {
        const checks = verified.checks || {};
        const caps = verified.capabilities || {};
        const asr = checks.realtimeAsr;
        const tts = checks.tts;
        const asrOk = typeof asr?.ok === 'boolean' ? asr.ok : Boolean(caps.realtimeAsr);
        const ttsOk = typeof tts?.ok === 'boolean' ? tts.ok : Boolean(caps.tts);
        const asrModel = String(asr?.model || '').trim();
        const asrCode = asr?.code || (!asrOk && asr?.status ? `HTTP ${asr.status}` : '');
        const ttsCode = tts?.code || (!ttsOk && tts?.status ? `HTTP ${tts.status}` : '');

        const asrPill = el(
          'span',
          `cv-cap-pill ${asrOk ? 'cv-cap-ok' : 'cv-cap-fail'}`,
          asrOk ? (asrModel ? `实时 ASR ✓ ${asrModel}` : '实时 ASR ✓') : `实时 ASR ✗${asrCode ? ` ${asrCode}` : ''}`,
        );
        asrPill.dataset.cvCap = 'realtimeAsr';
        const ttsPill = el(
          'span',
          `cv-cap-pill ${ttsOk ? 'cv-cap-ok' : 'cv-cap-fail'}`,
          ttsOk ? '语音合成 TTS ✓' : `语音合成 TTS ✗ ${ttsCode || '未开通'}`,
        );
        ttsPill.dataset.cvCap = 'tts';
        list.append(asrPill, ttsPill);

        if (!asrOk) failDetails.push(`实时 ASR 不可用：${asr?.message || (asrCode ? `错误码 ${asrCode}` : '鉴权或连通性校验失败')}`);
        if (!ttsOk) failDetails.push(`语音合成 TTS 不可用：${tts?.message || (ttsCode ? `错误码 ${ttsCode}` : '当前密钥未开通语音合成权限')}`);
      } else if (configured) {
        const pill = el('span', 'cv-cap-pill', '未验真');
        pill.dataset.cvCap = 'unverified';
        list.append(pill);
      }
    }
    if (list.childNodes.length === 0) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    wrap.append(list);
    if (failDetails.length > 0) {
      wrap.append(el('p', 'cv-cap-detail', failDetails.join('；')));
    }
  }

  async function mutateKey(keyId, method, payload, feedbackEl, buttons, okText) {
    for (const b of buttons) b.disabled = true;
    const pendingText = method === 'DELETE'
      ? '正在清除…'
      : (VALIDATED_KEYS.has(keyId) ? '正在连接上游校验并加密保存…' : '正在加密保存…');
    renderFeedback(feedbackEl, { text: pendingText, kind: '' });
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
        const info = {
          text: msg,
          kind: 'error',
          checks: data.checks || null,
          preservedNote: method === 'PUT',
        };
        feedbackByKey.set(keyId, info);
        renderFeedback(feedbackEl, info);
        return;
      }
      const info = { text: okText, kind: 'ok' };
      feedbackByKey.set(keyId, info);
      await refresh();
    } catch (err) {
      const msg = err?.message ? `网络错误：${err.message}` : '网络错误，请稍后重试';
      const info = { text: msg, kind: 'error', preservedNote: method === 'PUT' };
      feedbackByKey.set(keyId, info);
      renderFeedback(feedbackEl, info);
    } finally {
      for (const b of buttons) b.disabled = false;
    }
  }

  async function testKey(keyId, payload, { feedbackEl, capWrap, badgeEl, buttons, isTestingUnsaved, configured }) {
    for (const b of buttons) b.disabled = true;
    renderFeedback(feedbackEl, { text: '正在连接上游测试连通性…', kind: '' });
    try {
      const res = await fetch(`/api/capabilities/keys/${encodeURIComponent(keyId)}/test`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        const msg = data.error || data.message || `连通性测试未通过（HTTP ${res.status}）`;
        const info = { text: msg, kind: 'error', checks: data.checks || null };
        feedbackByKey.set(keyId, info);
        renderFeedback(feedbackEl, info);
        if (data.checks && (!isTestingUnsaved || !configured)) {
          renderCapabilitySummary(capWrap, keyId, { ok: false, checks: data.checks }, configured);
        }
        return;
      }
      const verified = data.verified || data.key?.verified || null;
      if (verified && (!isTestingUnsaved || !configured)) {
        renderCapabilitySummary(capWrap, keyId, verified, true);
        if (badgeEl && !isTestingUnsaved && verified.ok) {
          badgeEl.textContent = '已验证入库';
          badgeEl.classList.add('is-configured');
        }
      }
      const allChecks = verified?.checks ? Object.values(verified.checks).filter((c) => c && typeof c === 'object') : [];
      const hasPartialFail = allChecks.some((c) => c.ok === false);
      const okText = hasPartialFail ? '连通性测试完成（部分能力未开通，详见下方）' : '连通性测试通过（未覆盖已保存密钥）';
      const info = { text: okText, kind: 'ok', checks: verified?.checks || null };
      feedbackByKey.set(keyId, info);
      renderFeedback(feedbackEl, info);
    } catch (err) {
      const msg = err?.message ? `测试请求失败：${err.message}` : '网络错误，未能完成连通性测试';
      const info = { text: msg, kind: 'error' };
      feedbackByKey.set(keyId, info);
      renderFeedback(feedbackEl, info);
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

  function safeAzureLoginUrl(url) {
    try {
      const u = new URL(String(url || '').trim());
      if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return '';
      const trusted = (['microsoft.com', 'www.microsoft.com', 'aka.ms'].includes(u.hostname) && u.pathname === '/devicelogin')
        || (u.hostname === 'login.microsoft.com' && u.pathname === '/device')
        || (u.hostname === 'login.microsoftonline.com' && u.pathname === '/common/oauth2/deviceauth');
      return trusted ? u.href : '';
    } catch { return ''; }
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
              renderFeedback(feedbackEl, { text: data.error || `导入失败（HTTP ${resp.status}）`, kind: 'error' });
              stopAzureFlow();
              renderAzureDeviceFlowBox(box, feedbackEl);
              return;
            }
            stopAzureFlow();
            feedbackByKey.set('azure_speech', { text: `已自动导入 Azure Speech Key（${res.name} · ${res.location}）`, kind: 'ok' });
            await refresh();
          } catch (err) {
            renderFeedback(feedbackEl, { text: err?.message ? `导入请求失败：${err.message}` : '网络错误，导入失败', kind: 'error' });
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
      renderFeedback(feedbackEl, { text: ok ? '已复制设备码，请在 Azure 页面粘贴完成登录' : '复制失败', kind: ok ? 'ok' : 'error' });
    });
    codeRow.append(copyBtn);
    const loginHref = safeAzureLoginUrl(activeAzureFlow.verificationUri);
    if (loginHref) {
      const link = el('a', 'cv-btn cv-btn-primary cv-link-btn', '前往 Azure 登录 ↗');
      link.href = loginHref;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      codeRow.append(link);
    }
    const cancelBtn = el('button', 'cv-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => {
      stopAzureFlow();
      renderAzureDeviceFlowBox(box, feedbackEl);
      renderFeedback(feedbackEl, { text: '已取消 Azure 登录', kind: '' });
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
        if (feedbackEl) renderFeedback(feedbackEl, { text: '设备码已过期，请重新发起登录。', kind: 'error' });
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
          if (live.feedbackEl) renderFeedback(live.feedbackEl, { text: data.error || `Azure 登录失败（HTTP ${resp.status}）`, kind: 'error' });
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
        if (live.feedbackEl) renderFeedback(live.feedbackEl, { text: data.error || '未找到可用的 Azure Speech 资源', kind: 'error' });
      } catch (err) {
        if (!activeAzureFlow || activeAzureFlow.flowId !== flowId) return;
        activeAzureFlow.errorCount = (activeAzureFlow.errorCount || 0) + 1;
        if (activeAzureFlow.errorCount >= 5) {
          stopAzureFlow();
          const live = getLiveAzureDom();
          if (live.box && live.feedbackEl) renderAzureDeviceFlowBox(live.box, live.feedbackEl);
          if (live.feedbackEl) {
            renderFeedback(live.feedbackEl, {
              text: err?.message ? `网络持续中断（${err.message}），已停止轮询，请重试。` : '网络持续中断，已停止轮询，请重试。',
              kind: 'error',
            });
          }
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
    const source = item.source === 'vault' || item.source === 'none'
      ? item.source
      : (configured ? 'vault' : 'none');
    const isVault = source === 'vault' || configured;
    const verifiedOk = Boolean(item.verified && item.verified.ok);
    const hasVaultOverride = item.hasVaultOverride !== undefined ? Boolean(item.hasVaultOverride) : isVault;
    const isValidatedKey = VALIDATED_KEYS.has(keyId);
    const specs = resolveFieldSpecs(item);
    const card = el('article', 'cv-card');
    card.dataset.keyId = keyId;
    card.dataset.cvSource = source;

    const badgeText = isVault ? (verifiedOk ? '已验证入库' : '已加密入库') : '未配置';
    const badgeEl = el('span', `cv-badge${isVault ? ' is-configured' : ''}`, badgeText);
    const head = el('div', 'cv-card-head');
    head.append(
      el('h5', 'cv-card-title', item.label || BUILT_IN[keyId]?.label || keyId),
      badgeEl,
    );
    card.append(head);

    if (isVault) {
      const hints = specs
        .filter((s) => s.secret || s.name === 'region')
        .map((s) => { const v = getFieldVal(item, s.name, s.secret); return v ? `${s.label}: ${v}` : ''; })
        .filter(Boolean);
      if (hints.length > 0) card.append(el('p', 'cv-masked-hint', hints.join(' · ')));
    }

    const capWrap = el('div', 'cv-cap-wrap hidden');
    capWrap.dataset.cvCapWrap = 'true';
    renderCapabilitySummary(capWrap, keyId, item.verified || null, isVault);
    card.append(capWrap);

    const prev = feedbackByKey.get(keyId);
    const feedbackEl = el('div', 'cv-feedback');
    feedbackEl.setAttribute('role', 'status');
    renderFeedback(feedbackEl, prev || null);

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
        renderFeedback(feedbackEl, { text: '正在向 Microsoft Entra ID 申请设备码…', kind: '' });
        try {
          const resp = await fetch('/api/capabilities/azure-speech/device-code', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok || !data.ok || !data.flowId) {
            renderFeedback(feedbackEl, { text: data.error || `申请设备码失败（HTTP ${resp.status}）`, kind: 'error' });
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
          renderFeedback(feedbackEl, { text: '请在浏览器输入上方设备码完成 Azure 登录，Hub 将自动拉取并加密保存 Speech Key…', kind: '' });
          scheduleAzurePoll(data.flowId, data.interval || 5);
        } catch (err) {
          renderFeedback(feedbackEl, { text: err?.message ? `发起 Azure 登录失败：${err.message}` : '网络错误，未能发起 Azure 登录', kind: 'error' });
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

    const form = el('form', 'cv-form');
    form.autocomplete = 'off';
    const fieldInputs = [];
    const primarySpecs = specs.filter((s) => !s.advanced);
    const advancedSpecs = specs.filter((s) => s.advanced);

    const buildFieldNode = (spec) => {
      const fieldWrap = el('label', 'cv-field');
      fieldWrap.append(el('span', 'cv-label', spec.label));
      const uniqueName = `cv-${keyId.replace(/[^a-zA-Z0-9_-]/g, '_')}--${spec.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      let input;
      if (spec.options) {
        input = el('select', 'cv-input cv-select');
        input.name = uniqueName;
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
        input.name = uniqueName;
        input.dataset.fieldName = spec.name;
        if (spec.secret) {
          input.type = 'password';
          input.autocomplete = 'new-password';
          input.spellcheck = false;
          input.setAttribute('data-1p-ignore', 'true');
          input.setAttribute('data-lpignore', 'true');
          input.setAttribute('data-bwignore', 'true');
          const masked = hasVaultOverride ? getFieldVal(item, spec.name, true) : '';
          input.placeholder = masked
            ? `已保存：${masked}（留空保留原值）`
            : (spec.placeholder || '输入密钥');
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

    if (advancedSpecs.length > 0) {
      const advFold = el('details', 'cv-advanced-fold');
      advFold.dataset.cvAdvancedFold = 'true';
      advFold.append(el('summary', 'cv-manual-summary', '高级选项（可选）'));
      const advBody = el('div', 'cv-advanced-body');
      for (const spec of advancedSpecs) advBody.append(buildFieldNode(spec));
      advFold.append(advBody);
      form.append(advFold);
    }

    const actions = el('div', 'cv-actions');
    const saveBtn = el('button', 'cv-btn cv-btn-primary', isValidatedKey ? '校验并保存' : '保存');
    saveBtn.type = 'submit';
    const buttons = [saveBtn];
    actions.append(saveBtn);

    if (isValidatedKey) {
      const testBtn = el('button', 'cv-btn cv-btn-secondary', '测试连通性');
      testBtn.type = 'button';
      testBtn.dataset.cvTestBtn = 'true';
      buttons.push(testBtn);
      actions.append(testBtn);
      testBtn.addEventListener('click', () => {
        const fields = {};
        let hasEdits = false;
        let missingSecret = false;
        for (const { spec, input, initial } of fieldInputs) {
          const val = input.value.trim();
          if (spec.secret) {
            if (val) {
              fields[spec.name] = val;
              hasEdits = true;
            } else if (!hasVaultOverride) {
              missingSecret = true;
            }
          } else {
            if (val !== initial) hasEdits = true;
            if (val || initial) fields[spec.name] = val;
          }
        }
        if (missingSecret) {
          renderFeedback(feedbackEl, { text: '请先填写完整密钥后再测试连通性', kind: 'error' });
          return;
        }
        const payload = (hasEdits || !hasVaultOverride) ? { fields } : {};
        testKey(keyId, payload, {
          feedbackEl,
          capWrap,
          badgeEl,
          buttons,
          isTestingUnsaved: hasEdits,
          configured: isVault,
        });
      });
    }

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
      for (const { spec, input, initial } of fieldInputs) {
        const val = input.value.trim();
        if (spec.secret) {
          if (val) fields[spec.name] = val;
          else if (!hasVaultOverride) missingSecret = true;
        } else if (val || initial) {
          fields[spec.name] = val;
        }
      }
      if (missingSecret) {
        renderFeedback(feedbackEl, { text: '请填写完整密钥后再保存', kind: 'error' });
        return;
      }
      mutateKey(
        keyId,
        'PUT',
        { fields },
        feedbackEl,
        buttons,
        isValidatedKey ? '已验证连通性并加密保存' : '已加密保存并即时生效',
      );
    });

    form.append(feedbackEl);
    card.append(form);
    return card;
  }

  function render(keys = lastKeys) {
    const panel = getPanel();
    if (!panel) return;
    lastKeys = Array.isArray(keys) ? keys : [];
    const head = el('div', 'cv-head');
    head.append(
      el('h4', 'cv-title', '云能力密钥（加密存储 · 只写不读）'),
      el('p', 'cv-desc', '密钥在 Hub 端加密落盘，用于 Hub Speech 热读取，浏览器端绝不回显明文。'),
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
        const res = await fetch('/api/capabilities/keys', { credentials: 'same-origin' });
        if (res.status === 401 || res.status === 403 || !res.ok) {
          if (res.status === 401 || res.status === 403) setVisible(false);
          return null;
        }
        const data = await res.json().catch(() => null);
        if (!data || !Array.isArray(data.keys)) { setVisible(false); return null; }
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
    for (const id of ['devices-btn', 'settings-btn', 'tab-btn-auth', 'auth-subtab-vault']) {
      document.getElementById(id)?.addEventListener('click', () => setTimeout(() => refresh(), 0));
    }
  }

  window.CapabilityVaultUi = { refresh, render };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindObservers, { once: true });
  else bindObservers();
})();

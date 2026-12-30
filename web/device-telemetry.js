(() => {
  'use strict';

  const DEFAULT_ASR_TEST_PHRASE = '你好小智，今天天气怎么样，帮我看看桌上有什么。';
  const MAX_RECORD_SECONDS = 15;
  const TARGET_SAMPLE_RATE = 16000;
  const deviceStates = new Map();

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  const PRESET_LABELS = { fast: '快速', balanced: '均衡', deep: '深入思考', custom: '自定义' };
  const PAUSE_LABELS = new Map([
    ['smooth', '播报流畅'],
    ['gen_wait_tool', '等生成（工具抑制流式）'],
    ['gen_wait_llm', '等生成（模型出句慢）'],
    ['playback_synth_gap', '播放中卡顿（句间合成等待）'],
    ['playback_underrun', '播放中卡顿（音频欠载）'],
    ['mixed', '混合原因（等生成与播放卡顿）'],
  ]);

  function formatPrefetch(stats) {
    const { ttsPrefetchCount: count, ttsPrefetchHits: hits } = stats;
    if (!(count > 0) || typeof hits !== 'number') return '—';
    return `${Math.round((hits / count) * 100)}%（${hits}/${count}）`;
  }
  function formatPresetLabel(value) {
    const raw = String(value || '').trim().toLowerCase();
    return PRESET_LABELS[raw] || (String(value || '').trim() || '自定义');
  }

  function formatEngineLabel(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw || raw === 'auto') return '自动';
    if (raw === 'azure') return 'Azure';
    if (raw === 'volcengine') return '火山豆包';
    return String(value || '').trim();
  }

  function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    if (ms >= 10000) return `${(ms / 1000).toFixed(1)}s`;
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
    return `${Math.round(ms)}ms`;
  }

  function formatP50P90(series) {
    if (!series || !series.count || series.p50 === null || series.p50 === undefined) return '—';
    const p50 = formatMs(series.p50);
    const p90 = series.p90 !== null && series.p90 !== undefined ? formatMs(series.p90) : '—';
    return series.count > 1 ? `${p50} / ${p90}` : p50;
  }

  function formatShortTime(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
    } catch { return '—'; }
  }

  const normalizeCompareText = (text) => String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

  function computeCharAccuracy(expected, actual) {
    const exp = normalizeCompareText(expected);
    if (!exp) return null;
    const act = normalizeCompareText(actual);
    if (!act) return 0;
    const m = exp.length;
    const n = act.length;
    const prev = new Uint16Array(n + 1);
    const curr = new Uint16Array(n + 1);
    for (let j = 0; j <= n; j += 1) prev[j] = j;
    for (let i = 1; i <= m; i += 1) {
      curr[0] = i;
      const ec = exp.charCodeAt(i - 1);
      for (let j = 1; j <= n; j += 1) {
        const cost = ec === act.charCodeAt(j - 1) ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      prev.set(curr);
    }
    const dist = prev[n];
    const denom = Math.max(m, n);
    return Math.max(0, Math.min(100, Math.round((1 - dist / denom) * 100)));
  }

  function resampleMono(samples, fromRate, toRate = TARGET_SAMPLE_RATE) {
    if (!(samples instanceof Float32Array) || samples.length === 0) return new Float32Array(0);
    const srcRate = Number(fromRate) || toRate;
    if (srcRate === toRate) return samples;
    const ratio = srcRate / toRate;
    const outLen = Math.max(1, Math.round(samples.length / ratio));
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = samples[Math.min(idx, samples.length - 1)] || 0;
      const s1 = samples[Math.min(idx + 1, samples.length - 1)] || s0;
      out[i] = s0 + (s1 - s0) * frac;
    }
    return out;
  }

  function encodePcm16Wav(floatSamples, sampleRate = TARGET_SAMPLE_RATE) {
    const len = floatSamples instanceof Float32Array ? floatSamples.length : 0;
    const dataBytes = len * 2;
    const buf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buf);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); writeStr(8, 'WAVE');
    writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, dataBytes, true);
    let offset = 44;
    for (let i = 0; i < len; i += 1) {
      const clamped = Math.max(-1, Math.min(1, floatSamples[i] || 0));
      view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
      offset += 2;
    }
    return new Uint8Array(buf);
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 8192)));
    }
    return btoa(binary);
  }

  function readWavDurationMs(arrayBuffer) {
    if (!(arrayBuffer instanceof ArrayBuffer) || arrayBuffer.byteLength <= 44) return null;
    try {
      const view = new DataView(arrayBuffer);
      const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
      const byteRate = riff === 'RIFF' ? view.getUint32(28, true) : 0;
      return byteRate > 0 ? Math.round(((arrayBuffer.byteLength - 44) / byteRate) * 1000) : null;
    } catch { return null; }
  }

  function getState(deviceId) {
    const key = String(deviceId || '').trim() || '_default';
    let st = deviceStates.get(key);
    if (!st) {
      st = {
        asrOpen: false, telemetryOpen: false, asrMode: 'current', asrPhrase: DEFAULT_ASR_TEST_PHRASE,
        asrStatus: 'idle', asrNotice: '', asrError: '', results: [], meta: null,
        audioUrl: '', recorder: null, abortController: null, runSeq: 0,
      };
      deviceStates.set(key, st);
    }
    return st;
  }

  function revokeAudioUrl(st) {
    if (st.audioUrl) {
      try { URL.revokeObjectURL(st.audioUrl); } catch { /* ignore */ }
      st.audioUrl = '';
    }
  }

  function stopRecorderCleanup(st) {
    const rec = st.recorder;
    if (!rec) return;
    st.recorder = null;
    if (rec.maxTimer) clearTimeout(rec.maxTimer);
    try { rec.processor?.disconnect(); } catch { /* ignore */ }
    try { rec.source?.disconnect(); } catch { /* ignore */ }
    try { rec.stream?.getTracks?.().forEach((t) => t.stop()); } catch { /* ignore */ }
    try { rec.audioCtx?.close?.(); } catch { /* ignore */ }
  }

  function abortInFlight(st) {
    st.runSeq += 1;
    if (st.abortController) {
      try { st.abortController.abort(); } catch { /* ignore */ }
      st.abortController = null;
    }
    stopRecorderCleanup(st);
  }

  function syncLivePanel(panelEl, device, ctx) {
    const live = panelEl?.isConnected
      ? panelEl
      : document.querySelector(`[data-device-asr-test-panel="${CSS.escape(String(device?.deviceId || ''))}"]`);
    if (live) renderAsrPanelBody(live, device, ctx);
  }

  function supportsRestStt(providers, name) {
    const p = providers?.[name];
    if (!p) return false;
    return Array.isArray(p.operations) ? p.operations.includes('stt') : Boolean(p.configured);
  }

  function resolveLoopbackTtsProvider(speechCapabilities) {
    const pr = speechCapabilities?.providers;
    const ready = (p) => Boolean(p?.configured && p?.capabilities?.tts !== false && (!Array.isArray(p?.operations) || p.operations.length === 0 || p.operations.includes('tts')));
    if (ready(pr?.azure)) return 'azure';
    if (ready(pr?.volcengine)) return 'volcengine';
    return 'auto';
  }

  function resolveTargets(mode, device, speechCapabilities) {
    const pr = speechCapabilities?.providers;
    const azSttOk = pr ? supportsRestStt(pr, 'azure') : true;
    const vcSttOk = pr ? supportsRestStt(pr, 'volcengine') : false;
    if (mode === 'azure') {
      return azSttOk ? { targets: ['azure'], unsupportedNote: '' } : { targets: [], unsupportedNote: 'Azure 语音尚未配置 REST STT，请先前往「设置 → 云能力密钥」配置 Azure Speech。' };
    }
    if (mode === 'volcengine') {
      return vcSttOk ? { targets: ['volcengine'], unsupportedNote: '' } : { targets: [], unsupportedNote: '火山豆包仅支持实时流式 ASR（WebSocket），不支持 REST 环回测试；请改选 Azure 或通过小机器人实机对话查看下方端到端遥测。' };
    }
    if (mode === 'compare') {
      const ready = ['azure', 'volcengine'].filter((p) => (p === 'azure' ? azSttOk : vcSttOk));
      return ready.length >= 2 ? { targets: ready, unsupportedNote: '' } : { targets: [], unsupportedNote: '火山豆包仅支持实时 WS，无 REST STT；请改选 Azure 进行环回测试。' };
    }
    const devAsr = String(device?.asrProvider || device?.speechProvider || 'auto').trim().toLowerCase() || 'auto';
    if (devAsr === 'volcengine' && !vcSttOk) {
      return { targets: [], unsupportedNote: '当前设备使用火山豆包实时 ASR（WebSocket），不支持 REST 测试；请切换模式为「仅 Azure」做环回测试，或实机对话查看下方实时遥测。' };
    }
    if (devAsr === 'azure' && !azSttOk) {
      return { targets: [], unsupportedNote: 'Azure 语音尚未配置 REST STT，请先前往「设置 → 云能力密钥」配置 Azure Speech。' };
    }
    if (devAsr === 'auto') {
      if (azSttOk) return { targets: ['azure'], unsupportedNote: '' };
      if (vcSttOk) return { targets: ['volcengine'], unsupportedNote: '' };
      return { targets: [], unsupportedNote: '当前尚无支持 REST STT 的语音引擎，请先前往「设置 → 云能力密钥」配置 Azure Speech。' };
    }
    return { targets: [devAsr], unsupportedNote: '' };
  }

  async function callSttProvider(audioBase64, provider, expectedPhrase = '', signal = undefined) {
    const startedAt = performance.now();
    try {
      const res = await fetch('/api/speech/stt', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({ audioBase64, contentType: 'audio/wav; codecs=audio/pcm; samplerate=16000', provider, language: 'zh-CN', diarization: false }),
      });
      const roundTripMs = Math.max(0, Math.round(performance.now() - startedAt));
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        const errText = [data?.error || `HTTP ${res.status}`, data?.hint || ''].filter(Boolean).join(' — ');
        return { requestedProvider: provider, provider: data?.provider || provider, ok: false, text: '', roundTripMs, serverLatencyMs: null, confidence: null, accuracyPct: null, error: errText };
      }
      const text = String(data.text || '').trim();
      return {
        requestedProvider: provider, provider: String(data.provider || provider), ok: true, text, roundTripMs,
        serverLatencyMs: typeof data.latencyMs === 'number' && Number.isFinite(data.latencyMs) ? Math.round(data.latencyMs) : null,
        confidence: typeof data.confidence === 'number' && Number.isFinite(data.confidence) ? data.confidence : null,
        accuracyPct: expectedPhrase ? computeCharAccuracy(expectedPhrase, text) : null, error: '',
      };
    } catch (err) {
      return { requestedProvider: provider, provider, ok: false, text: '', roundTripMs: Math.max(0, Math.round(performance.now() - startedAt)), serverLatencyMs: null, confidence: null, accuracyPct: null, error: err?.message || '网络请求失败' };
    }
  }

  function renderAsrResults(container, st) {
    if (st.asrError) container.appendChild(createEl('div', 'dt-status is-error', st.asrError));
    else if (st.asrNotice) container.appendChild(createEl('div', 'dt-status', st.asrNotice));

    if (st.meta) {
      const metaParts = [st.meta.source === 'loopback' ? `环回 TTS：${formatEngineLabel(st.meta.ttsProvider)} (${formatMs(st.meta.ttsLatencyMs)})` : '来源：麦克风录音'];
      if (st.meta.audioDurationMs !== null) metaParts.push(`时长 ${formatMs(st.meta.audioDurationMs)}`);
      if (st.meta.audioBytes) metaParts.push(`${(st.meta.audioBytes / 1024).toFixed(1)} KB`);
      container.appendChild(createEl('div', 'dt-meta-line', metaParts.join(' · ')));
    }

    if (st.audioUrl && st.asrStatus === 'idle') {
      const audio = document.createElement('audio');
      audio.className = 'dt-audio-preview'; audio.controls = true; audio.preload = 'metadata'; audio.src = st.audioUrl;
      container.appendChild(audio);
    }

    if (st.results.length > 0) {
      const list = createEl('div', 'dt-result-list');
      for (const r of st.results) {
        const card = createEl('div', `dt-result-item${r.ok ? '' : ' is-error'}`);
        const top = createEl('div', 'dt-result-head');
        top.appendChild(createEl('span', 'dt-result-provider', r.requestedProvider === 'auto' ? `自动 → ${formatEngineLabel(r.provider)}` : formatEngineLabel(r.provider)));
        const pills = createEl('div', 'dt-result-pills');
        pills.appendChild(createEl('span', 'dt-metric-pill', r.serverLatencyMs !== null ? `服务 ${formatMs(r.serverLatencyMs)} / 往返 ${formatMs(r.roundTripMs)}` : `往返 ${formatMs(r.roundTripMs)}`));
        if (r.ok && r.accuracyPct !== null) pills.appendChild(createEl('span', `dt-metric-pill${r.accuracyPct >= 90 ? ' is-good' : (r.accuracyPct < 70 ? ' is-warn' : '')}`, `字准 ${r.accuracyPct}%`));
        if (r.ok && r.confidence !== null) pills.appendChild(createEl('span', 'dt-metric-pill', `置信 ${Math.round(r.confidence * 100)}%`));
        top.appendChild(pills);
        card.append(top, r.ok ? createEl('div', 'dt-result-text', r.text || '（识别结果为空）') : createEl('div', 'dt-result-error', `识别失败：${r.error}`));
        list.appendChild(card);
      }
      container.appendChild(list);
    }
  }

  function renderAsrPanelBody(panelEl, device, ctx) {
    const st = getState(device.deviceId);
    const { speechCapabilities, onFeedback } = ctx || {};
    const frag = document.createDocumentFragment();

    const providers = speechCapabilities?.providers;
    const azSttOk = providers ? supportsRestStt(providers, 'azure') : true;
    const vcSttOk = providers ? supportsRestStt(providers, 'volcengine') : false;
    const bothSttOk = azSttOk && vcSttOk;
    if ((st.asrMode === 'volcengine' && !vcSttOk) || (st.asrMode === 'compare' && !bothSttOk) || (st.asrMode === 'azure' && !azSttOk)) {
      st.asrMode = azSttOk ? 'azure' : 'current';
    }
    const header = createEl('div', 'dt-panel-head');
    header.appendChild(createEl('span', 'dt-panel-title', bothSttOk ? 'ASR 识别测试（支持 A/B 对比）' : 'ASR 识别测试（REST）'));
    const closeBtn = createEl('button', 'dt-close-btn', '收起');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => { stopDevice(device.deviceId); st.asrOpen = false; ctx?.onToggle?.(); });
    header.appendChild(closeBtn);
    frag.appendChild(header);

    const row = createEl('div', 'dt-controls-row');
    const modeSelect = createEl('select', 'device-select dt-mode-select');
    modeSelect.dataset.asrTestMode = device.deviceId;
    modeSelect.setAttribute('aria-label', '选择 ASR 测试引擎');
    const options = [
      { value: 'current', label: '按设备当前配置', disabled: false },
      { value: 'azure', label: azSttOk ? '仅 Azure' : '仅 Azure（未配置）', disabled: !azSttOk },
      { value: 'volcengine', label: vcSttOk ? '仅火山豆包' : '火山豆包（仅实时 WS，不支持 REST 测试）', disabled: !vcSttOk },
      { value: 'compare', label: bothSttOk ? '双引擎 A/B 对比（Azure vs 火山）' : '双引擎 A/B 对比（火山无 REST STT）', disabled: !bothSttOk },
    ];
    for (const opt of options) {
      const o = document.createElement('option');
      o.value = opt.value; o.textContent = opt.label; o.disabled = Boolean(opt.disabled);
      modeSelect.appendChild(o);
    }
    modeSelect.value = st.asrMode;
    modeSelect.disabled = st.asrStatus !== 'idle';
    modeSelect.addEventListener('change', () => { st.asrMode = modeSelect.value; });
    row.appendChild(modeSelect);

    const phraseInput = createEl('input', 'dt-phrase-input');
    phraseInput.type = 'text';
    phraseInput.value = st.asrPhrase;
    phraseInput.placeholder = '输入测试文本（用于合成环回 & 字准确率评估）';
    phraseInput.dataset.asrTestPhrase = device.deviceId;
    phraseInput.setAttribute('aria-label', 'ASR 测试标准语料');
    phraseInput.disabled = st.asrStatus !== 'idle';
    phraseInput.addEventListener('input', () => { st.asrPhrase = phraseInput.value; });
    row.appendChild(phraseInput);
    frag.appendChild(row);

    const btnRow = createEl('div', 'dt-btn-row');
    const isRec = st.asrStatus === 'recording';
    const isReq = st.asrStatus === 'requesting';
    const isRunning = st.asrStatus === 'running';

    const micBtn = createEl('button', `device-action-btn${isRec ? ' is-danger' : ''}`, isRec ? '停止并识别' : (isReq ? '请求权限…' : '录音测试'));
    micBtn.type = 'button';
    micBtn.dataset.asrTestMic = device.deviceId;
    micBtn.disabled = isRunning || isReq;
    micBtn.addEventListener('click', () => {
      if (st.asrStatus === 'recording') void finishMicRecording(panelEl, device, ctx);
      else if (st.asrStatus === 'idle') void startMicRecording(panelEl, device, ctx);
    });

    const loopBtn = createEl('button', 'device-action-btn is-primary', isRunning ? '测试中…' : '合成环回测试');
    loopBtn.type = 'button';
    loopBtn.dataset.asrTestLoopback = device.deviceId;
    loopBtn.disabled = isRec || isReq || isRunning;
    loopBtn.addEventListener('click', () => {
      if (st.asrStatus === 'idle') void runLoopbackTest(panelEl, device, ctx);
    });

    btnRow.append(micBtn, loopBtn);
    frag.appendChild(btnRow);

    renderAsrResults(frag, st);
    panelEl.replaceChildren(frag);
  }

  async function startMicRecording(panelEl, device, ctx) {
    const st = getState(device.deviceId);
    if (st.asrStatus !== 'idle') return;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      st.asrError = '当前浏览器环境不支持麦克风录音，请使用「合成环回测试」。';
      syncLivePanel(panelEl, device, ctx);
      return;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      st.asrError = '当前浏览器不支持 Web Audio 录音，请使用「合成环回测试」。';
      syncLivePanel(panelEl, device, ctx);
      return;
    }
    const seq = ++st.runSeq;
    st.asrStatus = 'requesting';
    st.asrError = '';
    st.asrNotice = '正在请求麦克风权限…';
    syncLivePanel(panelEl, device, ctx);

    let stream = null;
    let audioCtx = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      if (st.runSeq !== seq || !st.asrOpen) {
        stream.getTracks?.().forEach((t) => t.stop());
        return;
      }
      audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      if (st.runSeq !== seq || !st.asrOpen) {
        stream.getTracks?.().forEach((t) => t.stop());
        try { audioCtx.close(); } catch { /* ignore */ }
        return;
      }
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      const chunks = [];
      let sampleCount = 0;
      const maxSamples = Math.floor(audioCtx.sampleRate * MAX_RECORD_SECONDS);

      processor.onaudioprocess = (ev) => {
        if (st.asrStatus !== 'recording' || st.runSeq !== seq) return;
        const input = ev.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input.length);
        copy.set(input);
        chunks.push(copy);
        sampleCount += copy.length;
        if (sampleCount >= maxSamples) void finishMicRecording(panelEl, device, ctx);
      };
      source.connect(processor);
      processor.connect(audioCtx.destination);

      const maxTimer = setTimeout(() => {
        if (st.asrStatus === 'recording' && st.runSeq === seq) void finishMicRecording(panelEl, device, ctx);
      }, MAX_RECORD_SECONDS * 1000 + 300);

      st.recorder = { stream, audioCtx, source, processor, chunks, sampleRate: audioCtx.sampleRate, maxTimer };
      st.asrStatus = 'recording';
      st.asrNotice = `正在录音（最长 ${MAX_RECORD_SECONDS} 秒），说完请点「停止并识别」…`;
      syncLivePanel(panelEl, device, ctx);
    } catch (err) {
      stream?.getTracks?.().forEach((t) => t.stop());
      try { audioCtx?.close?.(); } catch { /* ignore */ }
      if (st.runSeq !== seq) return;
      stopRecorderCleanup(st);
      st.asrStatus = 'idle';
      st.asrNotice = '';
      st.asrError = `无法开启麦克风：${err?.message || '权限被拒绝'}（可改用「合成环回测试」）`;
      syncLivePanel(panelEl, device, ctx);
    }
  }

  async function finishMicRecording(panelEl, device, ctx) {
    const st = getState(device.deviceId);
    const rec = st.recorder;
    if (!rec) {
      st.asrStatus = 'idle';
      syncLivePanel(panelEl, device, ctx);
      return;
    }
    const { chunks, sampleRate } = rec;
    stopRecorderCleanup(st);

    const totalSamples = chunks.reduce((sum, c) => sum + c.length, 0);
    if (totalSamples < Math.floor((sampleRate || 16000) * 0.2)) {
      st.asrStatus = 'idle';
      st.asrNotice = '';
      st.asrError = '录音时长过短（< 0.2 秒），请重试。';
      syncLivePanel(panelEl, device, ctx);
      return;
    }

    const seq = ++st.runSeq;
    const ctrl = new AbortController();
    st.abortController = ctrl;
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    const resampled = resampleMono(merged, sampleRate, TARGET_SAMPLE_RATE);
    const wavBytes = encodePcm16Wav(resampled, TARGET_SAMPLE_RATE);
    revokeAudioUrl(st);
    st.audioUrl = URL.createObjectURL(new Blob([wavBytes], { type: 'audio/wav' }));
    const audioBase64 = uint8ToBase64(wavBytes);

    const { targets, unsupportedNote } = resolveTargets(st.asrMode, device, ctx?.speechCapabilities);
    if (targets.length === 0) {
      st.asrStatus = 'idle'; st.asrNotice = ''; st.asrError = unsupportedNote || '当前所选引擎不支持 REST STT 测试。';
      syncLivePanel(panelEl, device, ctx);
      return;
    }

    st.asrStatus = 'running';
    st.asrError = '';
    st.asrNotice = `正在识别录音（${targets.map(formatEngineLabel).join(' vs ')}）…`;
    st.meta = { source: 'mic', audioBytes: wavBytes.byteLength, audioDurationMs: Math.round((resampled.length / TARGET_SAMPLE_RATE) * 1000) };
    syncLivePanel(panelEl, device, ctx);

    try {
      const results = await Promise.all(targets.map((p) => callSttProvider(audioBase64, p, '', ctrl.signal)));
      if (st.runSeq !== seq || !st.asrOpen) return;
      st.results = results; st.asrStatus = 'idle';
      st.asrNotice = results.every((r) => r.ok) ? '录音识别完成' : '';
      syncLivePanel(panelEl, device, ctx);
    } finally {
      if (st.abortController === ctrl) st.abortController = null;
    }
  }

  async function runLoopbackTest(panelEl, device, ctx) {
    const st = getState(device.deviceId);
    if (st.asrStatus !== 'idle') return;
    const { targets, unsupportedNote } = resolveTargets(st.asrMode, device, ctx?.speechCapabilities);
    if (targets.length === 0) {
      st.asrError = unsupportedNote || '当前所选引擎不支持 REST STT 测试。';
      st.asrNotice = ''; st.results = []; st.meta = null;
      syncLivePanel(panelEl, device, ctx);
      return;
    }
    const seq = ++st.runSeq;
    const ctrl = new AbortController();
    st.abortController = ctrl;
    const phrase = String(st.asrPhrase || '').trim() || DEFAULT_ASR_TEST_PHRASE;
    st.asrPhrase = phrase; st.asrStatus = 'running'; st.asrError = ''; st.results = []; st.meta = null;
    revokeAudioUrl(st);
    st.asrNotice = '步骤 1/2：正在合成标准测试 WAV 音频…';
    syncLivePanel(panelEl, device, ctx);

    try {
      const ttsStart = performance.now();
      const ttsTarget = resolveLoopbackTtsProvider(ctx?.speechCapabilities);
      const ttsRes = await fetch('/api/speech/tts', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal, body: JSON.stringify({ text: phrase, provider: ttsTarget, outputFormat: 'wav' }),
      });
      if (st.runSeq !== seq || !st.asrOpen) return;
      if (!ttsRes.ok) {
        const errData = await ttsRes.json().catch(() => ({}));
        throw new Error([errData?.error || `TTS 合成失败 (HTTP ${ttsRes.status})`, errData?.hint || ''].filter(Boolean).join(' — '));
      }
      const ttsRtMs = Math.max(0, Math.round(performance.now() - ttsStart));
      const ttsHeaderMs = Number(ttsRes.headers.get('x-speech-latency-ms'));
      const ttsProvider = ttsRes.headers.get('x-speech-provider') || 'auto';
      const wavBuf = await ttsRes.arrayBuffer();
      if (st.runSeq !== seq || !st.asrOpen) return;
      if (!wavBuf || wavBuf.byteLength === 0) throw new Error('TTS 返回了空音频');

      const wavBytes = new Uint8Array(wavBuf);
      st.audioUrl = URL.createObjectURL(new Blob([wavBytes], { type: 'audio/wav' }));
      st.meta = {
        source: 'loopback',
        ttsProvider,
        ttsLatencyMs: Number.isFinite(ttsHeaderMs) && ttsHeaderMs > 0 ? Math.round(ttsHeaderMs) : ttsRtMs,
        audioBytes: wavBytes.byteLength,
        audioDurationMs: readWavDurationMs(wavBuf),
      };

      st.asrNotice = `步骤 2/2：正在识别（${targets.map(formatEngineLabel).join(' vs ')}）…`;
      syncLivePanel(panelEl, device, ctx);

      const audioBase64 = uint8ToBase64(wavBytes);
      const results = await Promise.all(targets.map((p) => callSttProvider(audioBase64, p, phrase, ctrl.signal)));
      if (st.runSeq !== seq || !st.asrOpen) return;
      st.results = results; st.asrStatus = 'idle';
      st.asrNotice = results.every((r) => r.ok) ? '合成环回 ASR 测试完成' : '';
      syncLivePanel(panelEl, device, ctx);
    } catch (err) {
      if (st.runSeq !== seq || !st.asrOpen) return;
      st.asrStatus = 'idle'; st.asrNotice = ''; st.asrError = err?.message || '合成环回测试失败';
      syncLivePanel(panelEl, device, ctx);
    } finally {
      if (st.abortController === ctrl) st.abortController = null;
    }
  }

  function buildAsrTestPanel(device, ctx) {
    const st = getState(device.deviceId);
    if (!st.asrOpen) return null;
    const panel = createEl('div', 'dt-asr-panel');
    panel.dataset.deviceAsrTestPanel = device.deviceId;
    renderAsrPanelBody(panel, device, ctx);
    return panel;
  }

  function makeStatTile(label, value, sub = '') {
    const tile = createEl('div', 'dt-stat-tile');
    tile.append(createEl('span', 'dt-stat-label', label), createEl('span', 'dt-stat-value', value));
    if (sub) tile.appendChild(createEl('span', 'dt-stat-sub', sub));
    return tile;
  }

  function formatShare(partMs, totalMs) {
    if (typeof partMs !== 'number' || typeof totalMs !== 'number' || totalMs <= 0 || partMs < 0) return '';
    return `${Math.min(100, Math.round((partMs / totalMs) * 100))}%`;
  }

  function buildTelemetrySection(device, ctx = {}) {
    const st = getState(device.deviceId);
    const { telemetry = null, diagnostics: diag = null } = device;
    const lt = telemetry?.lastTurn || null;
    const { e2eTelemetry: e2e = null, asrTelemetry: asr = null, audioFrontend: af = null, lastDiagnostics: lastDiag = null } = diag || {};

    const details = createEl('details', 'dt-telemetry');
    details.dataset.deviceTelemetryPanel = device.deviceId;
    details.open = st.telemetryOpen;
    details.addEventListener('toggle', () => { st.telemetryOpen = details.open; });

    const headlineParts = ['端到端遥测（ASR · Agent · TTS）'];
    if (lt?.ttfaMs !== null && lt?.ttfaMs !== undefined) headlineParts.push(`首音 TTFA ${formatMs(lt.ttfaMs)}`);
    else if (lt?.totalMs !== null && lt?.totalMs !== undefined) headlineParts.push(`最近 ${formatMs(lt.totalMs)}`);
    const turnCount = e2e?.total || telemetry?.turns || 0;
    headlineParts.push(turnCount > 0 ? `共 ${turnCount} 轮` : '待采集');
    details.appendChild(createEl('summary', 'dt-telemetry-summary', headlineParts.join(' · ')));

    const body = createEl('div', 'dt-telemetry-body');
    const topBar = createEl('div', 'dt-frontend-bar');
    const pills = createEl('div', 'dt-frontend-pills');
    if (af) {
      pills.append(
        createEl('span', `dt-chip${af.denoiseAvailable ? ' is-good' : ''}`, af.denoiseAvailable ? `降噪 ${af.denoiseBackend || 'ONNX'}` : `高通 ${af.highpassHz || 80}Hz`),
        createEl('span', `dt-chip${af.vadAvailable ? ' is-good' : ''}`, af.vadAvailable ? `VAD ${af.vadBackend || 'Silero'}` : 'VAD 能量'),
      );
    }
    if (telemetry) {
      pills.appendChild(createEl('span', 'dt-chip', `轮次 ${telemetry.turns ?? 0}`));
      if (telemetry.noiseFiltered > 0) pills.appendChild(createEl('span', 'dt-chip', `滤噪 ${telemetry.noiseFiltered}`));
      if (telemetry.sttErrors > 0) pills.appendChild(createEl('span', 'dt-chip is-warn', `ASR 错 ${telemetry.sttErrors}`));
      if (telemetry.ttsErrors > 0) pills.appendChild(createEl('span', 'dt-chip is-warn', `TTS 错 ${telemetry.ttsErrors}`));
    }
    const asrCircuit = device?.asrCircuit || diag?.asrCircuit || null;
    const asrBadge = window.DeviceVoiceprintUi?.renderAsrHealthBadge?.(asrCircuit);
    if (asrBadge) pills.appendChild(asrBadge);
    topBar.appendChild(pills);
    if (typeof ctx.onRefresh === 'function') {
      const refreshBtn = createEl('button', 'dt-mini-btn', '刷新遥测');
      refreshBtn.type = 'button'; refreshBtn.dataset.telemetryRefresh = device.deviceId;
      refreshBtn.addEventListener('click', () => { ctx.onRefresh(); });
      topBar.appendChild(refreshBtn);
    }
    body.appendChild(topBar);
    if (lastDiag?.lastError) body.appendChild(createEl('div', 'dt-status is-error', `最近网关告警：${lastDiag.lastError}`));
    const waterfall = window.DeviceVoiceprintUi?.renderE2eWaterfall?.(lt || e2e, asrCircuit);
    if (waterfall) body.appendChild(waterfall);
    const hwSection = window.DeviceVoiceprintUi?.renderHardwareHealthSection?.(diag?.hardwareHealth);
    if (hwSection) body.appendChild(hwSection);
    const availSection = window.DeviceVoiceprintUi?.renderAvailabilitySection?.(diag?.availability);
    if (availSection) body.appendChild(availSection);

    // Section A: Latest turn breakdown
    const appendSec = (title, metaText, content) => {
      const block = createEl('div', 'dt-section');
      const secHead = createEl('div', 'dt-section-head');
      secHead.appendChild(createEl('span', 'dt-section-title', title));
      if (metaText) secHead.appendChild(createEl('span', 'dt-section-meta', metaText));
      block.append(secHead, content);
      body.appendChild(block);
    };
    const makeRow = (name, metrics, isError = false) => {
      const item = createEl('div', `dt-row-item${isError ? ' is-error' : ''}`);
      item.append(createEl('span', 'dt-row-name', name), createEl('span', 'dt-row-metrics', metrics));
      return item;
    };

    if (lt) {
      const metaBadges = [
        lt.speedPreset ? `预设 ${formatPresetLabel(lt.speedPreset)}` : '',
        lt.executionMode ? `模式 ${lt.executionMode}` : '',
        lt.reasoningEffort ? `思考 ${lt.reasoningEffort}` : '',
        lt.model || '',
        lt.streamed === true ? '流式播报' : (lt.streamed === false ? '整句回退' : ''),
        PAUSE_LABELS.get(lt.pauseDiagnosis),
        lt.ttsMuted === true ? '播报音量 0% · 无声' : '',
        typeof lt.toolCalls === 'number' && lt.toolCalls > 0 ? `工具 ${lt.toolCalls}` : '',
        lt.updatedAt ? formatShortTime(lt.updatedAt) : '',
      ].filter(Boolean);
      const grid = createEl('div', 'dt-stat-grid');
      if (lt.denoiseMs !== null && lt.denoiseMs !== undefined) grid.appendChild(makeStatTile('降噪', formatMs(lt.denoiseMs), lt.vadMethod || ''));
      grid.append(
        makeStatTile('ASR 识别', formatMs(lt.sttMs), [formatEngineLabel(lt.asrProvider), lt.asrUsedStreaming ? '流式' : '', formatShare(lt.sttMs, lt.totalMs)].filter(Boolean).join(' · ')),
        makeStatTile('Agent 首字', formatMs(lt.agentTtftMs), lt.model || ''),
        makeStatTile('Agent 总耗时', formatMs(lt.agentTotalMs), formatShare(lt.agentTotalMs, lt.totalMs)),
        makeStatTile('TTS 首音', formatMs(lt.ttsFirstMs), formatEngineLabel(lt.ttsProvider)),
        makeStatTile('首音 TTFA', formatMs(lt.ttfaMs), lt.spokenSentences ? `${lt.spokenSentences} 句` : ''),
        makeStatTile('端到端总计', formatMs(lt.totalMs), lt.ok ? '成功' : '异常'),
      );
      if (PAUSE_LABELS.has(lt.pauseDiagnosis)) {
        grid.append(
          makeStatTile('播前等待', formatMs(lt.preTtsWaitMs), lt.fallbackSynthWaitMs != null ? `回退首包 ${formatMs(lt.fallbackSynthWaitMs)}` : ''),
          makeStatTile('每句首包最大等待', formatMs(lt.ttsSentenceFirstMaxMs)),
          makeStatTile('句间最大静音', formatMs(lt.ttsMaxInterSentenceGapMs), lt.ttsMaxInterSentenceGapMs != null
            ? `等模型 ${formatMs(lt.interSentenceLlmWaitMaxMs)} · 等合成 ${formatMs(lt.interSentenceSynthWaitMaxMs)}` : ''),
          makeStatTile('音频欠载', lt.ttsUnderruns != null ? `${lt.ttsUnderruns} 次` : '—'),
          makeStatTile('工具抑制流式', lt.streamSuppressedByTool ? `${lt.streamSuppressCount ?? 0} 次抑制` : '否'),
          makeStatTile('句间预取命中率', formatPrefetch(lt)),
        );
      }
      appendSec('最近一轮全链路拆解', metaBadges.join(' · '), grid);
    }

    if (e2e && e2e.total > 0 && e2e.series) {
      const grid = createEl('div', 'dt-stat-grid');
      for (const [label, series] of [
        ['ASR P50/P90', e2e.series.sttMs], ['Agent 首字', e2e.series.agentTtftMs], ['Agent 总计', e2e.series.agentTotalMs],
        ['TTS 首音', e2e.series.ttsFirstMs], ['首音 TTFA', e2e.series.ttfaMs], ['端到端总计', e2e.series.totalMs],
      ]) grid.appendChild(makeStatTile(label, formatP50P90(series), `n=${series?.count ?? 0}`));
      const pauses = [...PAUSE_LABELS].filter(([key]) => e2e.pauseBreakdown?.[key] > 0);
      if (pauses.length > 0) {
        for (const [label, series] of [
          ['播前等待', e2e.series.preTtsWaitMs],
          ['每句首包最大等待', e2e.series.ttsSentenceFirstMaxMs],
          ['句间最大静音', e2e.series.ttsMaxInterSentenceGapMs],
        ]) grid.appendChild(makeStatTile(label, formatP50P90(series), `n=${series?.count ?? 0}`));
        grid.append(
          makeStatTile('工具抑制流式', `${e2e.streamSuppressedByToolCount ?? 0} 轮`, `共抑制 ${e2e.streamSuppressedCount ?? 0} 轮 / ${e2e.streamSuppressCount ?? 0} 次`),
          makeStatTile('句间预取命中率', formatPrefetch(e2e)),
          makeStatTile('播放中卡顿', `${e2e.playbackStallCount ?? 0} 轮`),
        );
        for (const [key, label] of pauses) grid.appendChild(makeStatTile(label, `${e2e.pauseBreakdown[key]} 轮`));
      }
      appendSec('全链路统计（P50 / P90）', `成功 ${e2e.ok}/${e2e.total} · 流式 ${e2e.streamedCount || 0} · 工具轮 ${e2e.toolTurnCount || 0}`, grid);
    }

    const asrRows = asr?.byProvider ? Object.values(asr.byProvider) : [];
    if (asrRows.length > 0) {
      const list = createEl('div', 'dt-row-list');
      for (const row of asrRows) {
        const name = row.model && row.model !== row.provider ? `${formatEngineLabel(row.provider)} (${row.model})` : formatEngineLabel(row.provider);
        list.appendChild(makeRow(name, [
          `${row.ok}/${row.total}`,
          row.ttftMs?.count ? `首字 ${formatP50P90(row.ttftMs)}` : '',
          row.e2fMs?.count ? `尾字 ${formatP50P90(row.e2fMs)}` : (row.totalMs?.count ? `耗时 ${formatP50P90(row.totalMs)}` : ''),
          row.fallbacks ? `回退 ${row.fallbacks}` : '',
        ].filter(Boolean).join(' · ')));
      }
      appendSec('ASR 引擎对比', `总 ${asr.total} · 回退 ${asr.fallbacks ?? 0}${asr.emptyCount ? ` · 空 ${asr.emptyCount}` : ''}`, list);
    }

    const presetOrder = ['fast', 'balanced', 'deep', 'custom'];
    const presetRows = e2e?.byPreset
      ? Object.entries(e2e.byPreset).map(([k, v]) => ({ key: v?.preset || k, ...v }))
        .sort((a, b) => (presetOrder.indexOf(a.key) + 1 || 99) - (presetOrder.indexOf(b.key) + 1 || 99))
      : [];
    if (presetRows.length > 0) {
      const list = createEl('div', 'dt-row-list');
      for (const p of presetRows) {
        list.appendChild(makeRow(`预设 · ${formatPresetLabel(p.key)}`, [
          `${p.ok}/${p.total}`,
          p.agentTtftMs?.count ? `首字 ${formatP50P90(p.agentTtftMs)}` : '',
          p.ttfaMs?.count ? `TTFA ${formatP50P90(p.ttfaMs)}` : '',
          p.totalMs?.count ? `总 ${formatP50P90(p.totalMs)}` : '',
        ].filter(Boolean).join(' · ')));
      }
      appendSec('预设模式实测对比（快速 / 均衡 / 深入思考）', '', list);
    }

    const modelRows = e2e?.byModel ? Object.values(e2e.byModel) : [];
    const ttsRows = e2e?.byTtsProvider ? Object.values(e2e.byTtsProvider) : [];
    if (modelRows.length > 0 || ttsRows.length > 0) {
      const list = createEl('div', 'dt-row-list');
      for (const m of modelRows) {
        list.appendChild(makeRow(`模型 · ${m.model}`, [
          `${m.ok}/${m.total}`,
          m.agentTtftMs?.count ? `首字 ${formatP50P90(m.agentTtftMs)}` : '',
          m.agentTotalMs?.count ? `总计 ${formatP50P90(m.agentTotalMs)}` : '',
          m.ttfaMs?.count ? `TTFA ${formatP50P90(m.ttfaMs)}` : '',
        ].filter(Boolean).join(' · ')));
      }
      for (const t of ttsRows) {
        const streamPct = t.total > 0 ? Math.round(((t.streamedCount || 0) / t.total) * 100) : 0;
        list.appendChild(makeRow(`TTS · ${formatEngineLabel(t.provider)}`, [
          `${t.ok}/${t.total}`, `流式 ${streamPct}%`,
          t.ttsFirstMs?.count ? `首音 ${formatP50P90(t.ttsFirstMs)}` : '',
          t.ttsTotalMs?.count ? `播报 ${formatP50P90(t.ttsTotalMs)}` : '',
        ].filter(Boolean).join(' · ')));
      }
      appendSec('Agent 模型 & TTS 对比', '', list);
    }

    const recent = Array.isArray(e2e?.recent) ? e2e.recent.slice(0, 5) : [];
    if (recent.length > 0) {
      const list = createEl('div', 'dt-row-list');
      for (const r of recent) {
        const presetTag = r.speedPreset ? `[${formatPresetLabel(r.speedPreset)}] ` : '';
        const left = `${formatShortTime(r.ts)} · ${presetTag}${formatEngineLabel(r.asrProvider)} → ${r.model || 'default'} → ${formatEngineLabel(r.ttsProvider)}`;
        list.appendChild(makeRow(left, [
          PAUSE_LABELS.get(r.pauseDiagnosis),
          r.preTtsWaitMs != null ? `播前 ${formatMs(r.preTtsWaitMs)}` : '',
          r.ttsMaxInterSentenceGapMs != null ? `句间静音 ${formatMs(r.ttsMaxInterSentenceGapMs)}` : '',
          PAUSE_LABELS.has(r.pauseDiagnosis) && r.ttsUnderruns != null ? `欠载 ${r.ttsUnderruns} 次` : '',
          `ASR ${formatMs(r.sttMs)}`,
          r.agentTotalMs !== null && r.agentTotalMs !== undefined ? `Agent ${formatMs(r.agentTotalMs)}` : '',
          r.ttfaMs !== null && r.ttfaMs !== undefined ? `TTFA ${formatMs(r.ttfaMs)}` : '',
          `总 ${formatMs(r.totalMs)}`,
        ].filter(Boolean).join(' · '), !r.ok));
      }
      appendSec('最近对话轮次', '', list);
    }

    if (!lt && (!e2e || !e2e.total) && asrRows.length === 0) {
      body.appendChild(createEl('div', 'dt-empty', '暂无对话遥测数据 — 完成一轮小机器人语音对话后，这里将展示降噪、ASR、Agent 首字/总耗时、TTS 首音与首音 TTFA 分布。'));
    }
    details.appendChild(body);
    return details;
  }

  function stopDevice(deviceId, { dispose = false } = {}) {
    const key = String(deviceId || '').trim() || '_default';
    const st = deviceStates.get(key);
    if (!st) return;
    abortInFlight(st);
    st.asrStatus = 'idle'; st.asrNotice = '';
    if (dispose) { revokeAudioUrl(st); deviceStates.delete(key); }
  }
  function stopAll() {
    for (const [key, st] of deviceStates.entries()) {
      abortInFlight(st); st.asrStatus = 'idle'; st.asrNotice = ''; st.asrOpen = false;
      revokeAudioUrl(st); deviceStates.set(key, st);
    }
  }
  function toggleAsrTest(deviceId) {
    const st = getState(deviceId);
    if (st.asrOpen) { stopDevice(deviceId); st.asrOpen = false; } else { st.asrOpen = true; }
    return st.asrOpen;
  }
  const isAsrTestOpen = (deviceId) => getState(deviceId).asrOpen;
  function isInteractiveBusy() {
    for (const st of deviceStates.values()) {
      if (st.asrStatus === 'requesting' || st.asrStatus === 'recording' || st.asrStatus === 'running') return true;
    }
    return Boolean(document.activeElement?.closest?.('[data-device-asr-test-panel]'));
  }
  window.DeviceTelemetryUi = {
    DEFAULT_ASR_TEST_PHRASE, formatMs, computeCharAccuracy, resampleMono, encodePcm16Wav, readWavDurationMs,
    toggleAsrTest, isAsrTestOpen, isInteractiveBusy, stopDevice, stopAll, buildAsrTestPanel, buildTelemetrySection,
  };
})();

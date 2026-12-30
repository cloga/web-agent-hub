(() => {
  'use strict';

  const POLL_MAX_MS = 6000;
  const POLL_STEP_MS = 500;
  const stateByDevice = new Map();

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
    return `${Math.round(ms)}ms`;
  }

  function getDiagState(deviceId) {
    const key = String(deviceId || '_default').trim() || '_default';
    let st = stateByDevice.get(key);
    if (!st) {
      st = { running: false, report: null, copied: false, abortController: null, runSeq: 0 };
      stateByDevice.set(key, st);
    }
    return st;
  }

  function pickAsrLatency(asrTelemetry) {
    const rows = asrTelemetry?.byProvider ? Object.values(asrTelemetry.byProvider) : [];
    for (const row of rows) {
      const s = row?.e2fMs?.count ? row.e2fMs : (row?.totalMs?.count ? row.totalMs : null);
      if (s && typeof s.p50 === 'number') {
        return { p50: s.p50, p90: typeof s.p90 === 'number' ? s.p90 : s.p50, count: s.count };
      }
    }
    return null;
  }

  function formatDiagnosticError(err) {
    if (!err) return '';
    if (typeof err === 'string') return err.trim();
    if (typeof err === 'object') {
      const msg = String(err.userMessage || err.summary || err.message || err.code || '').trim();
      const status = typeof err.status === 'number' && Number.isFinite(err.status) ? `HTTP ${err.status}` : '';
      if (msg && status && !msg.includes(String(err.status))) return `${msg} (${status})`;
      return msg || status;
    }
    return String(err).trim();
  }

  function normalizeTelemetrySummary(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.summary && typeof raw.summary === 'object') return raw.summary;
    return raw;
  }

  function summarizeAsrCircuit(asrCircuit, configuredProvider = 'auto') {
    if (!asrCircuit || typeof asrCircuit !== 'object') {
      return { state: 'healthy', consecutiveFailures: 0, detail: '' };
    }
    const prov = asrCircuit.providers && typeof asrCircuit.providers === 'object' ? asrCircuit.providers : null;
    const volc = prov?.volcengine || null;
    const azure = prov?.azure || null;
    const volcTripped = Boolean(volc?.tripped);
    const azureTripped = Boolean(azure?.tripped);
    const degradedTo = String(asrCircuit.degradedTo || '').trim().toLowerCase();
    const rawState = String(asrCircuit.state || '').trim().toLowerCase();
    const maxFails = Math.max(
      Number(asrCircuit.consecutiveFailures) || 0,
      Number(volc?.consecutiveFailures) || 0,
      Number(azure?.consecutiveFailures) || 0,
    );
    const providerErr = formatDiagnosticError(
      (configuredProvider === 'volcengine' ? volc?.lastError : (configuredProvider === 'azure' ? azure?.lastError : null))
      || volc?.lastError || azure?.lastError || asrCircuit.lastError,
    );
    const configuredTripped = (configuredProvider === 'volcengine' && volcTripped)
      || (configuredProvider === 'azure' && azureTripped);

    if (
      (volcTripped && azureTripped)
      || configuredTripped
      || (asrCircuit.tripped === true && !degradedTo)
      || rawState === 'tripped'
    ) {
      return {
        state: 'tripped',
        consecutiveFailures: maxFails,
        detail: providerErr || (maxFails > 0 ? `连续失败 ${maxFails} 次，ASR 熔断保护已触发` : '全部 ASR 引擎触发熔断冷却'),
      };
    }
    if ((volcTripped && !azureTripped) || degradedTo === 'azure') {
      return {
        state: 'degraded',
        consecutiveFailures: maxFails,
        detail: volc?.lastError ? `火山 ASR 熔断（${formatDiagnosticError(volc.lastError)}），已自动降级到 Azure` : '火山 ASR 异常，已自动降级到 Azure',
      };
    }
    if ((azureTripped && !volcTripped) || degradedTo === 'volcengine') {
      return {
        state: 'degraded',
        consecutiveFailures: maxFails,
        detail: azure?.lastError ? `Azure ASR 熔断（${formatDiagnosticError(azure.lastError)}），已自动降级到火山` : 'Azure ASR 异常，已自动降级到火山',
      };
    }
    if (rawState === 'degraded' || maxFails > 0) {
      const threshold = Number(asrCircuit.failureThreshold) || 3;
      return {
        state: 'degraded',
        consecutiveFailures: maxFails,
        detail: providerErr ? `ASR 波动 (${maxFails}/${threshold})：${providerErr}` : `近期存在识别波动 (${maxFails}/${threshold})`,
      };
    }
    return { state: 'healthy', consecutiveFailures: 0, detail: '' };
  }

  function evaluateRouteDiagnostic({ health, device, liveProbe, speechCapabilities, checkedAt = new Date().toISOString() } = {}) {
    const steps = [];
    const baseDiag = device?.diagnostics && typeof device.diagnostics === 'object' ? device.diagnostics : {};
    const liveDiag = liveProbe?.diagnostics && typeof liveProbe.diagnostics === 'object' ? liveProbe.diagnostics : null;
    const af = liveDiag?.audioFrontend || baseDiag.audioFrontend || null;
    const asrCircuit = device?.asrCircuit || liveDiag?.asrCircuit || baseDiag.asrCircuit || null;
    const asrTel = normalizeTelemetrySummary(liveDiag?.asrTelemetry) || normalizeTelemetrySummary(baseDiag.asrTelemetry) || null;
    const e2e = normalizeTelemetrySummary(liveDiag?.e2eTelemetry) || normalizeTelemetrySummary(baseDiag.e2eTelemetry) || null;
    const lastDiag = { ...(baseDiag.lastDiagnostics || {}), ...(liveDiag?.lastDiagnostics || {}) };
    const sttErrText = formatDiagnosticError(lastDiag.lastSttError);
    const ttsErrText = formatDiagnosticError(lastDiag.lastTtsError);

    // 1. Hub API reachability
    if (health?.ok) {
      const extraMeta = health.protocol
        ? ` · Proto v${health.protocol}`
        : (health.version ? ` · v${health.version}` : '');
      steps.push({
        id: 'hub',
        label: 'Hub 控制面',
        status: health.rttMs > 1500 ? 'warn' : 'ok',
        metric: formatMs(health.rttMs),
        detail: `API 就绪 (HTTP ${health.status || 200}${extraMeta})`,
        hint: health.rttMs > 1500 ? '当前网络延迟偏高，可能影响指令下发与语音首音速度。' : '',
      });
    } else {
      steps.push({
        id: 'hub',
        label: 'Hub 控制面',
        status: 'error',
        metric: formatMs(health?.rttMs),
        detail: health?.error || `API 异常 (HTTP ${health?.status || 'ERR'})`,
        hint: '请检查当前设备网络或 Hub 后端状态。',
      });
    }

    // 2. Device & Gateway WebSocket / Relay link
    const hwList = Array.isArray(device?.connectedHardware) ? device.connectedHardware : [];
    const relayMode = String(device?.relayMode || 'lan').toUpperCase();
    if (!device?.online) {
      steps.push({
        id: 'ws',
        label: '设备 / 网关链路',
        status: 'error',
        metric: '离线',
        detail: '网关心跳已离线，无法触达硬件 WebSocket。',
        hint: '请确认 StackChan 网关进程在线、电源与 Wi-Fi 正常。',
      });
    } else if (hwList.length === 0) {
      steps.push({
        id: 'ws',
        label: '设备 / 网关链路',
        status: 'warn',
        metric: relayMode,
        detail: '网关在线，但当前未检测到小机器人硬件 WebSocket 连接。',
        hint: '检查小机器人是否休眠、掉网或未指向该局域网网关。',
      });
    } else if (liveProbe?.ok) {
      steps.push({
        id: 'ws',
        label: '设备 / 网关链路',
        status: 'ok',
        metric: `${relayMode} · ${formatMs(liveProbe.rttMs)}`,
        detail: `网关与 ${hwList.length} 台硬件实时握手通过`,
        hint: '',
      });
    } else {
      steps.push({
        id: 'ws',
        label: '设备 / 网关链路',
        status: 'warn',
        metric: relayMode,
        detail: liveProbe?.error ? `网关在线，但实机探活未回执（${liveProbe.error}）` : '网关在线（使用最近心跳快照）',
        hint: '若持续超时，请检查宿主机网络或重启 StackChan 网关。',
      });
    }

    // 3. Audio uplink & denoise / VAD frontend
    if (!af) {
      steps.push({
        id: 'audio',
        label: '音频上行 & 降噪',
        status: device?.online ? 'warn' : 'error',
        metric: '未上报',
        detail: '暂无音频前端状态（网关版本较旧或尚未完成首轮采样）。',
        hint: '唤醒小机器人说一句话后重新自检，即可查看降噪与 Silero VAD 状态。',
      });
    } else {
      const denoiseText = af.denoiseAvailable ? `降噪 ${af.denoiseBackend || 'ONNX'}` : `仅高通 ${af.highpassHz || 80}Hz`;
      const vadText = af.vadAvailable ? `VAD ${af.vadBackend || 'Silero'}` : '能量 VAD';
      const degraded = !af.denoiseAvailable || !af.vadAvailable;
      steps.push({
        id: 'audio',
        label: '音频上行 & 降噪',
        status: degraded ? 'warn' : 'ok',
        metric: af.denoiseAvailable ? 'ONNX' : '降级',
        detail: `${denoiseText} · ${vadText}`,
        hint: degraded ? '神经网络降噪或 Silero VAD 未启用，嘈杂环境可能影响识别率。' : '',
      });
    }

    // 4. ASR speech recognition & circuit breaker
    const asrProvider = String(device?.asrProvider || device?.speechProvider || 'auto').toLowerCase();
    const providers = speechCapabilities?.providers || {};
    const anyAsrReady = Object.values(providers).some((p) => p?.configured);
    const asrLat = pickAsrLatency(asrTel);
    const circuitSummary = summarizeAsrCircuit(asrCircuit, asrProvider);
    if (circuitSummary.state === 'tripped') {
      steps.push({
        id: 'asr',
        label: 'ASR 语音识别',
        status: 'error',
        metric: '已熔断',
        detail: sttErrText ? `熔断中：${sttErrText}` : `熔断中：${circuitSummary.detail}`,
        hint: '请前往「设置 → 云能力密钥」核查语音密钥额度，或在「大脑与语音」切换备用 ASR 引擎。',
      });
    } else if (sttErrText) {
      steps.push({
        id: 'asr',
        label: 'ASR 语音识别',
        status: 'error',
        metric: asrProvider,
        detail: `最近识别错误：${sttErrText}`,
        hint: '可使用上方「测试 ASR」环回测试定位密钥或网络故障。',
      });
    } else if (speechCapabilities && !anyAsrReady) {
      steps.push({
        id: 'asr',
        label: 'ASR 语音识别',
        status: 'error',
        metric: '未配置',
        detail: '云端未配置任何可用语音识别引擎。',
        hint: '请在「设置 → 云能力密钥」配置火山豆包或 Azure Speech。',
      });
    } else if (circuitSummary.state === 'degraded' || (asrTel?.fallbacks || 0) > 0) {
      steps.push({
        id: 'asr',
        label: 'ASR 语音识别',
        status: 'warn',
        metric: asrLat ? `P50 ${formatMs(asrLat.p50)}` : '已降级',
        detail: circuitSummary.detail || `当前降级/存在回退（回退 ${asrTel?.fallbacks || 0} 次）`,
        hint: '建议检查主 ASR 引擎网络连通性。',
      });
    } else {
      steps.push({
        id: 'asr',
        label: 'ASR 语音识别',
        status: 'ok',
        metric: asrLat ? `P50 ${formatMs(asrLat.p50)}` : asrProvider,
        detail: asrLat ? `P50 ${formatMs(asrLat.p50)} / P90 ${formatMs(asrLat.p90)}（n=${asrLat.count}）` : `引擎 ${asrProvider} 就绪（待对话采样）`,
        hint: '',
      });
    }

    // 5. TTS playback, mute check & E2E TTFA
    const vol = typeof device?.volume === 'number' ? device.volume : null;
    const ttfa = e2e?.series?.ttfaMs?.count ? e2e.series.ttfaMs : null;
    const ttsProvider = String(device?.ttsProvider || device?.speechProvider || 'auto').toLowerCase();
    if (ttsErrText) {
      steps.push({
        id: 'tts',
        label: 'TTS 播报 & 首音',
        status: 'error',
        metric: ttsProvider,
        detail: `最近播报错误：${ttsErrText}`,
        hint: '检查 TTS 密钥权限与音色配置，可点「测试播报」复测。',
      });
    } else if (vol === 0) {
      steps.push({
        id: 'tts',
        label: 'TTS 播报 & 首音',
        status: 'warn',
        metric: '静音 0%',
        detail: '扬声器当前处于静音（0%），回复将无声音输出。',
        hint: '前往「常用」标签页调高扬声器音量。',
      });
    } else {
      const slowTtfa = Boolean(ttfa && ttfa.p50 > 3500);
      steps.push({
        id: 'tts',
        label: 'TTS 播报 & 首音',
        status: slowTtfa ? 'warn' : 'ok',
        metric: ttfa ? `TTFA ${formatMs(ttfa.p50)}` : (vol !== null ? `音量 ${vol}%` : ttsProvider),
        detail: ttfa
          ? `首音 P50 ${formatMs(ttfa.p50)} / P90 ${formatMs(ttfa.p90)}${vol !== null ? ` · 音量 ${vol}%` : ''}`
          : `TTS ${ttsProvider} 就绪${vol !== null ? ` · 音量 ${vol}%` : ''}`,
        hint: slowTtfa ? '首音延迟偏慢，可在「常用」切换为「快速」预设。' : '',
      });
    }

    const overall = steps.some((s) => s.status === 'error')
      ? 'error'
      : (steps.some((s) => s.status === 'warn') ? 'warn' : 'ok');

    return { overall, checkedAt, steps };
  }

  function formatDiagnosticReportText(report, deviceName = '') {
    if (!report || !Array.isArray(report.steps)) return '';
    const icon = { ok: '[OK]', warn: '[WARN]', error: '[ERR]' };
    const lines = [
      `StackChan 链路自检 · ${deviceName || '未命名设备'} (${report.overall.toUpperCase()})`,
      `时间：${report.checkedAt || ''}`,
      ...report.steps.map((s) => `${icon[s.status] || '[?]'} ${s.label} (${s.metric}): ${s.detail}${s.hint ? ` — 建议：${s.hint}` : ''}`),
    ];
    return lines.join('\n');
  }

  async function probeLiveGatewayDiagnostics(deviceId, signal) {
    const started = performance.now();
    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({ action: 'get_diagnostics', payload: { asrLimit: 10, logLimit: 10 } }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.command?.commandId) {
        return { ok: false, error: data?.error || `HTTP ${res.status}` };
      }
      const cmdId = data.command.commandId;
      const deadline = Date.now() + POLL_MAX_MS;
      while (Date.now() < deadline) {
        if (signal?.aborted) return { ok: false, error: '已取消' };
        await new Promise((r) => setTimeout(r, POLL_STEP_MS));
        if (signal?.aborted) return { ok: false, error: '已取消' };
        const pollRes = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/commands/${encodeURIComponent(cmdId)}`, {
          credentials: 'same-origin',
          signal,
        });
        const pollData = await pollRes.json().catch(() => null);
        if (pollRes.ok && pollData?.status === 'completed') {
          const cmdRes = pollData.result && typeof pollData.result === 'object' ? pollData.result : null;
          if (cmdRes && cmdRes.ok === false) {
            return { ok: false, error: formatDiagnosticError(cmdRes.error) || '网关执行自检失败' };
          }
          const unwrappedDiag = cmdRes && cmdRes.diagnostics && typeof cmdRes.diagnostics === 'object'
            ? cmdRes.diagnostics
            : (cmdRes && (cmdRes.audioFrontend || cmdRes.lastDiagnostics || cmdRes.asrTelemetry || cmdRes.e2eTelemetry) ? cmdRes : null);
          return {
            ok: true,
            rttMs: Math.max(1, Math.round(performance.now() - started)),
            diagnostics: unwrappedDiag,
          };
        }
        if (pollRes.ok && pollData?.status === 'failed') {
          return { ok: false, error: formatDiagnosticError(pollData.error) || '网关执行自检失败' };
        }
      }
      return { ok: false, error: '网关回执超时 (6s)' };
    } catch (err) {
      return { ok: false, error: err?.name === 'AbortError' ? '已取消' : (err?.message || '探活请求失败') };
    }
  }

  async function runDiagnostic(device, ctx = {}) {
    const st = getDiagState(device?.deviceId);
    if (st.running) return st.report;
    const seq = ++st.runSeq;
    const ctrl = new AbortController();
    st.abortController = ctrl;
    st.running = true;
    st.copied = false;
    ctx.onUpdate?.();

    try {
      const healthStart = performance.now();
      let health;
      try {
        const hRes = await fetch('/api/health', { credentials: 'same-origin', signal: ctrl.signal });
        const hData = await hRes.json().catch(() => ({}));
        health = {
          ok: Boolean(hRes.ok && hData?.ok !== false),
          status: hRes.status,
          protocol: hData?.protocol || null,
          version: hData?.version || '',
          rttMs: Math.max(1, Math.round(performance.now() - healthStart)),
        };
      } catch (err) {
        health = { ok: false, status: 0, rttMs: Math.max(1, Math.round(performance.now() - healthStart)), error: err?.message || '网络不可达' };
      }

      const [liveProbe, latestCaps] = await Promise.all([
        device?.online ? probeLiveGatewayDiagnostics(device.deviceId, ctrl.signal) : Promise.resolve({ ok: false, error: '设备离线' }),
        ctx.speechCapabilities
          ? Promise.resolve(ctx.speechCapabilities)
          : fetch('/api/speech/capabilities', { credentials: 'same-origin', signal: ctrl.signal }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);

      if (st.runSeq !== seq) return null;
      st.report = evaluateRouteDiagnostic({
        health,
        device,
        liveProbe,
        speechCapabilities: latestCaps || ctx.speechCapabilities || null,
      });
      return st.report;
    } finally {
      if (st.abortController === ctrl) st.abortController = null;
      if (st.runSeq === seq) {
        st.running = false;
        ctx.onUpdate?.();
      }
    }
  }

  function buildDiagnosticCard(device, ctx = {}) {
    if (!device?.deviceId) return null;
    const st = getDiagState(device.deviceId);
    const card = el('section', 'drd-card');
    card.dataset.routeDiagnosticCard = device.deviceId;
    card.setAttribute('aria-label', '语音链路一键自检');

    const head = el('div', 'drd-head');
    const titleWrap = el('div', 'drd-title-wrap');
    titleWrap.appendChild(el('span', 'drd-title', '语音链路自检'));
    if (st.report) {
      const badgeLabel = st.report.overall === 'ok' ? '链路正常' : (st.report.overall === 'warn' ? '存在降级' : '发现异常');
      titleWrap.appendChild(el('span', `drd-badge is-${st.report.overall}`, badgeLabel));
    }
    const actions = el('div', 'drd-actions');
    const runBtn = el('button', 'device-action-btn is-primary drd-run-btn', st.running ? '检测中…' : (st.report ? '重新自检' : '一键自检'));
    runBtn.type = 'button';
    runBtn.disabled = st.running;
    runBtn.dataset.routeDiagnosticRun = device.deviceId;
    runBtn.addEventListener('click', () => { void runDiagnostic(device, ctx); });
    actions.appendChild(runBtn);

    if (st.report) {
      const copyBtn = el('button', 'dt-mini-btn', st.copied ? '已复制' : '复制摘要');
      copyBtn.type = 'button';
      copyBtn.dataset.routeDiagnosticCopy = device.deviceId;
      copyBtn.addEventListener('click', () => {
        const text = formatDiagnosticReportText(st.report, device.displayName || device.deviceId);
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(() => {
            st.copied = true;
            ctx.onUpdate?.();
          }).catch(() => {});
        }
      });
      actions.appendChild(copyBtn);
    }

    head.append(titleWrap, actions);
    card.appendChild(head);

    if (st.running) {
      card.appendChild(el('div', 'drd-hint', '正在依次检测 Hub API、网关 WebSocket、音频降噪、ASR 与 TTS 链路…'));
    } else if (!st.report) {
      card.appendChild(el('div', 'drd-hint', '点击「一键自检」快速定位 WebSocket、降噪/VAD、ASR 熔断、音量静音与首音延迟问题。'));
    } else {
      const list = el('div', 'drd-step-list');
      for (const step of st.report.steps) {
        const row = el('div', `drd-step is-${step.status}`);
        row.dataset.routeDiagnosticStep = step.id;
        const top = el('div', 'drd-step-top');
        const left = el('div', 'drd-step-name-wrap');
        left.append(el('span', `drd-dot is-${step.status}`), el('span', 'drd-step-name', step.label));
        top.append(left, el('span', 'drd-step-metric', step.metric));
        row.append(top, el('div', 'drd-step-detail', step.detail));
        if (step.hint) row.appendChild(el('div', 'drd-step-hint', `建议：${step.hint}`));
        list.appendChild(row);
      }
      card.appendChild(list);
    }
    return card;
  }

  function stopAll() {
    for (const st of stateByDevice.values()) {
      st.runSeq += 1;
      if (st.abortController) {
        try { st.abortController.abort(); } catch {}
        st.abortController = null;
      }
      st.running = false;
    }
  }

  if (typeof window !== 'undefined') {
    window.DeviceRouteDiagnosticUi = {
      formatDiagnosticError,
      evaluateRouteDiagnostic,
      formatDiagnosticReportText,
      runDiagnostic,
      buildDiagnosticCard,
      stopAll,
    };
  }
})();

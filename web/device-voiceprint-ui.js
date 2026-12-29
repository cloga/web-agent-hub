(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const WATERFALL_VIEW_W = 320;
  const WATERFALL_VIEW_H = 14;
  const MAX_FILTERED_ITEMS = 8;
  const MAX_PREVIEW_LEN = 48;

  const POLICY_SPECS = Object.freeze([
    { id: 'off', label: '关闭' },
    { id: 'tag', label: '仅标注' },
    { id: 'enrolled_only', label: '严格过滤' },
  ]);

  const THRESHOLD_SPECS = Object.freeze([
    { value: 0.68, label: '0.68 宽松' },
    { value: 0.75, label: '0.75 标准' },
    { value: 0.82, label: '0.82 严格' },
    { value: 0.88, label: '0.88 极严' },
  ]);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs = {}, text = '') {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text) node.textContent = text;
    return node;
  }

  function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    if (ms >= 10000) return `${(ms / 1000).toFixed(1)}s`;
    if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
    return `${Math.round(ms)}ms`;
  }

  function formatTimeHms(raw) {
    if (!raw) return '—';
    try {
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return '—';
      return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
    } catch { return '—'; }
  }

  function formatScore(val) {
    const n = Number(val);
    return Number.isFinite(n) ? n.toFixed(2) : '';
  }

  function truncateText(text, maxLen = MAX_PREVIEW_LEN) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }

  function renderSpeakerPill(lastSpeaker) {
    if (!lastSpeaker || typeof lastSpeaker !== 'object') return null;
    const name = String(lastSpeaker.speakerName || lastSpeaker.name || '').trim();
    const hasScore = typeof lastSpeaker.score === 'number' && Number.isFinite(lastSpeaker.score);
    const scoreText = hasScore ? formatScore(lastSpeaker.score) : '';
    const matched = Boolean(lastSpeaker.matched && name);
    const blocked = Boolean(lastSpeaker.dropped || lastSpeaker.shouldDrop || lastSpeaker.filtered);
    if (!matched && !blocked && !hasScore && !name) return null;

    let label = '';
    let mod = 'is-stranger';
    if (matched) {
      label = scoreText ? `声纹: ${name} · ${scoreText}` : `声纹: ${name}`;
      mod = 'is-matched';
    } else if (blocked) {
      label = scoreText ? `陌生人 · ${scoreText} (已拦截)` : '陌生人 (已拦截)';
      mod = 'is-blocked';
    } else {
      label = scoreText ? `陌生人 · ${scoreText}` : '陌生人';
      mod = 'is-stranger';
    }
    const pill = el('span', `device-pill dvp-speaker-pill ${mod}`, label);
    pill.dataset.speakerPill = '1';
    const titleParts = [label];
    if (typeof lastSpeaker.minScore === 'number' && Number.isFinite(lastSpeaker.minScore)) {
      titleParts.push(`阈值 ${formatScore(lastSpeaker.minScore)}`);
    } else if (typeof lastSpeaker.threshold === 'number' && Number.isFinite(lastSpeaker.threshold)) {
      titleParts.push(`阈值 ${formatScore(lastSpeaker.threshold)}`);
    }
    if (lastSpeaker.reason) titleParts.push(`原因: ${lastSpeaker.reason}`);
    pill.title = titleParts.join(' · ');
    return pill;
  }

  function renderAsrHealthBadge(asrCircuit) {
    if (!asrCircuit || typeof asrCircuit !== 'object') return null;
    const providers = asrCircuit.providers && typeof asrCircuit.providers === 'object' ? asrCircuit.providers : null;
    const volc = providers?.volcengine || null;
    const azure = providers?.azure || null;
    const volcTripped = Boolean(volc?.tripped);
    const azureTripped = Boolean(azure?.tripped);
    const degradedTo = String(asrCircuit.degradedTo || '').trim().toLowerCase();

    let label = 'ASR 正常';
    let mod = 'is-healthy';
    let detail = '';

    if ((volcTripped && azureTripped) || (asrCircuit.tripped === true && !degradedTo)) {
      const remMs = Math.max(Number(volc?.remainingCooldownMs) || 0, Number(azure?.remainingCooldownMs) || 0, Number(asrCircuit.remainingCooldownMs) || 0);
      const remSec = remMs > 0 ? Math.ceil(remMs / 1000) : 0;
      label = remSec >= 60 ? `熔断冷却 ${Math.ceil(remSec / 60)}m` : (remSec > 0 ? `熔断冷却 ${remSec}s` : '熔断冷却');
      mod = 'is-tripped';
      detail = volc?.lastError || azure?.lastError || asrCircuit.lastError || '全部 ASR 引擎触发熔断冷却';
    } else if ((volcTripped && !azureTripped) || degradedTo === 'azure') {
      label = '已降级 Azure';
      mod = 'is-degraded';
      detail = volc?.lastError ? `火山熔断：${volc.lastError}` : '火山 ASR 异常，已自动降级到 Azure';
    } else if ((azureTripped && !volcTripped) || degradedTo === 'volcengine') {
      label = '已降级火山';
      mod = 'is-degraded';
      detail = azure?.lastError ? `Azure 熔断：${azure.lastError}` : 'Azure ASR 异常，已自动降级到火山';
    } else {
      const maxFails = Math.max(Number(volc?.consecutiveFailures) || 0, Number(azure?.consecutiveFailures) || 0);
      const threshold = Number(asrCircuit.failureThreshold) || 3;
      if (maxFails > 0) {
        label = `ASR 波动 (${maxFails}/${threshold})`;
        mod = 'is-degraded';
        detail = volc?.lastError || azure?.lastError || '近期存在识别失败，尚未触发熔断';
      } else {
        detail = '语音识别链路正常';
      }
    }

    const badge = el('span', `dt-chip dvp-asr-badge ${mod}`, label);
    badge.dataset.asrHealthBadge = '1';
    if (detail) badge.title = detail;
    return badge;
  }

  function resolveLatestTurn(e2eTelemetry) {
    if (!e2eTelemetry || typeof e2eTelemetry !== 'object') return null;
    if (
      typeof e2eTelemetry.sttMs === 'number'
      || typeof e2eTelemetry.ttfaMs === 'number'
      || typeof e2eTelemetry.totalMs === 'number'
      || typeof e2eTelemetry.ttsFirstMs === 'number'
    ) return e2eTelemetry;
    if (e2eTelemetry.lastTurn && typeof e2eTelemetry.lastTurn === 'object') return e2eTelemetry.lastTurn;
    if (Array.isArray(e2eTelemetry.recent) && e2eTelemetry.recent.length > 0) return e2eTelemetry.recent[0];
    return null;
  }

  function renderE2eWaterfall(e2eTelemetry, asrCircuit) {
    const turn = resolveLatestTurn(e2eTelemetry);
    const asrBadge = renderAsrHealthBadge(asrCircuit);
    if (!turn) return null;

    const numOrZero = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const agentMs = numOrZero(turn.agentTtftMs) || numOrZero(turn.agentTotalMs);
    const stages = [
      { key: 'denoise', label: '降噪', ms: numOrZero(turn.denoiseMs), cls: 'is-denoise' },
      { key: 'asr', label: 'ASR', ms: numOrZero(turn.sttMs), cls: 'is-asr' },
      { key: 'agent', label: 'Agent 首字', ms: agentMs, cls: 'is-agent' },
      { key: 'tts', label: 'TTS 首音', ms: numOrZero(turn.ttsFirstMs), cls: 'is-tts' },
    ];
    const sumMs = stages.reduce((acc, s) => acc + s.ms, 0);
    if (sumMs <= 0) return null;

    const ttfaMs = numOrZero(turn.ttfaMs) || numOrZero(turn.totalMs) || sumMs;
    const box = el('div', 'dt-section dvp-waterfall');
    box.dataset.e2eWaterfall = '1';

    const head = el('div', 'dt-section-head');
    const titleWrap = el('div', 'dvp-wf-title-wrap');
    titleWrap.appendChild(el('span', 'dt-section-title', '单轮延迟瀑布图'));
    if (asrBadge) titleWrap.appendChild(asrBadge);
    head.append(titleWrap, el('span', 'dt-section-meta dvp-wf-ttfa', `TTFA ${formatMs(ttfaMs)}`));
    box.appendChild(head);

    const svg = svgEl('svg', {
      class: 'dvp-wf-svg',
      viewBox: `0 0 ${WATERFALL_VIEW_W} ${WATERFALL_VIEW_H}`,
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': `单轮端到端延迟分布，首音 TTFA ${formatMs(ttfaMs)}`,
    });
    svg.appendChild(svgEl('rect', {
      x: 0, y: 0, width: WATERFALL_VIEW_W, height: WATERFALL_VIEW_H, rx: 4, class: 'dvp-wf-track',
    }));

    const activeStages = stages.filter((s) => s.ms > 0);
    let cursorX = 0;
    const gap = activeStages.length > 1 ? 1.5 : 0;
    const usableW = Math.max(10, WATERFALL_VIEW_W - gap * Math.max(0, activeStages.length - 1));
    activeStages.forEach((stage, idx) => {
      const isLast = idx === activeStages.length - 1;
      const rawW = (stage.ms / sumMs) * usableW;
      const segW = isLast ? Math.max(2, WATERFALL_VIEW_W - cursorX) : Math.max(4, Math.min(rawW, WATERFALL_VIEW_W - cursorX - 2));
      const rect = svgEl('rect', {
        x: cursorX.toFixed(1),
        y: 0,
        width: segW.toFixed(1),
        height: WATERFALL_VIEW_H,
        rx: 2,
        class: `dvp-wf-seg ${stage.cls}`,
      });
      rect.appendChild(svgEl('title', {}, `${stage.label}: ${formatMs(stage.ms)}`));
      svg.appendChild(rect);
      cursorX += segW + gap;
    });
    box.appendChild(svg);

    const legend = el('div', 'dvp-wf-legend');
    for (const stage of stages) {
      const item = el('span', 'dvp-wf-legend-item');
      const dot = el('span', `dvp-wf-dot ${stage.cls}`);
      dot.setAttribute('aria-hidden', 'true');
      item.append(dot, el('span', 'dvp-wf-legend-label', stage.label), el('span', 'dvp-wf-legend-val', formatMs(stage.ms)));
      legend.appendChild(item);
    }
    box.appendChild(legend);
    return box;
  }

  function resolveVoiceprintData(diagnostics) {
    const root = diagnostics && typeof diagnostics === 'object' ? diagnostics : {};
    const lastDiag = root.lastDiagnostics && typeof root.lastDiagnostics === 'object' ? root.lastDiagnostics : {};
    const vp = (root.voiceprint && typeof root.voiceprint === 'object' && root.voiceprint)
      || (root.voiceprints && typeof root.voiceprints === 'object' && root.voiceprints)
      || (lastDiag.voiceprint && typeof lastDiag.voiceprint === 'object' && lastDiag.voiceprint)
      || (root.speakerProfiles && typeof root.speakerProfiles === 'object' && root.speakerProfiles)
      || {};
    const rawBackend = String(vp.backend || vp.engine || '').trim().toLowerCase();
    const isOnnx = rawBackend.includes('onnx') || rawBackend.includes('3d-speaker') || rawBackend.includes('sherpa');
    const engineLabel = isOnnx ? 'ONNX 3D-Speaker' : '频谱声纹';
    const rawPolicy = String(vp.gatePolicy || 'tag').trim().toLowerCase();
    const gatePolicy = POLICY_SPECS.some((p) => p.id === rawPolicy) ? rawPolicy : 'tag';
    const minScore = typeof vp.minScore === 'number' && Number.isFinite(vp.minScore) ? vp.minScore : null;
    const profiles = Array.isArray(vp.profiles) ? vp.profiles : [];
    const recentFiltered = Array.isArray(root.recentFiltered)
      ? root.recentFiltered
      : (Array.isArray(lastDiag.recentFiltered)
        ? lastDiag.recentFiltered
        : (Array.isArray(vp.recentFiltered) ? vp.recentFiltered : []));
    return { isOnnx, engineLabel, gatePolicy, minScore, profiles, recentFiltered };
  }

  function renderVoiceprintSection({ diagnostics = null, onCommand = null, onRefresh = null, isBusy = false } = {}) {
    const vp = resolveVoiceprintData(diagnostics);
    const policyLabel = POLICY_SPECS.find((p) => p.id === vp.gatePolicy)?.label || '仅标注';
    const section = el('details', 'dt-telemetry dvp-details');
    section.dataset.voiceprintSection = '1';

    const summary = el('summary', 'dt-telemetry-summary', `声纹管理 · ${policyLabel} · ${vp.profiles.length} 人`);
    section.appendChild(summary);

    const body = el('div', 'dvp-body');

    const head = el('div', 'dvp-head');
    const badges = el('div', 'dvp-head-badges');
    badges.append(
      el('span', `dt-chip${vp.isOnnx ? ' is-good' : ''}`, vp.engineLabel),
      el('span', `dt-chip${vp.gatePolicy === 'enrolled_only' ? ' is-good' : ''}`, `策略：${policyLabel}`),
    );
    if (vp.minScore !== null) badges.appendChild(el('span', 'dt-chip', `阈值 ${formatScore(vp.minScore)}`));
    head.appendChild(badges);
    body.appendChild(head);

    const runVpCmd = async (payload, successMsg) => {
      if (typeof onCommand !== 'function') return;
      const ok = await onCommand('manage_voiceprints', payload, successMsg);
      if (ok && typeof onRefresh === 'function') onRefresh();
    };

    const policyRow = el('div', 'dvp-control-row');
    policyRow.appendChild(el('span', 'dvp-control-label', '策略'));
    const policyGroup = el('div', 'dvp-seg-group');
    policyGroup.setAttribute('role', 'group');
    policyGroup.setAttribute('aria-label', '声纹过滤策略');
    for (const spec of POLICY_SPECS) {
      const active = vp.gatePolicy === spec.id;
      const btn = el('button', `dvp-seg-btn${active ? ' is-active' : ''}`, spec.label);
      btn.type = 'button';
      btn.disabled = Boolean(isBusy);
      btn.dataset.vpPolicyBtn = spec.id;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.addEventListener('click', () => {
        void runVpCmd({ action: 'set_policy', gatePolicy: spec.id }, `已切换声纹策略为「${spec.label}」`);
      });
      policyGroup.appendChild(btn);
    }
    policyRow.appendChild(policyGroup);
    body.appendChild(policyRow);

    const threshRow = el('div', 'dvp-control-row');
    threshRow.appendChild(el('span', 'dvp-control-label', '阈值'));
    const threshGroup = el('div', 'dvp-seg-group');
    threshGroup.setAttribute('role', 'group');
    threshGroup.setAttribute('aria-label', '声纹相似度阈值');
    for (const spec of THRESHOLD_SPECS) {
      const active = vp.minScore !== null && Math.abs(vp.minScore - spec.value) < 0.015;
      const btn = el('button', `dvp-seg-btn${active ? ' is-active' : ''}`, spec.label);
      btn.type = 'button';
      btn.disabled = Boolean(isBusy);
      btn.dataset.vpThresholdBtn = String(spec.value);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.addEventListener('click', () => {
        void runVpCmd({ action: 'set_min_score', minScore: spec.value }, `已设置声纹阈值为 ${spec.value}`);
      });
      threshGroup.appendChild(btn);
    }
    threshRow.appendChild(threshGroup);
    body.appendChild(threshRow);

    const profBlock = el('div', 'dt-section');
    const profHead = el('div', 'dt-section-head');
    profHead.append(el('span', 'dt-section-title', '已录入声纹'), el('span', 'dt-section-meta', `${vp.profiles.length} 个`));
    profBlock.appendChild(profHead);
    if (vp.profiles.length > 0) {
      const list = el('div', 'dvp-profile-list');
      for (const p of vp.profiles) {
        const name = String(p?.name || p?.id || '').trim();
        if (!name) continue;
        const samples = Math.max(1, Number(p?.sampleCount ?? p?.samples) || 1);
        const row = el('div', 'dvp-profile-row');
        const info = el('div', 'dvp-profile-info');
        info.append(el('span', 'dvp-profile-name', name), el('span', 'dvp-profile-meta', `${samples} 条样本`));
        const delBtn = el('button', 'dvp-del-btn', '删除');
        delBtn.type = 'button';
        delBtn.disabled = Boolean(isBusy);
        delBtn.dataset.vpDeleteName = name;
        delBtn.addEventListener('click', () => {
          void runVpCmd({ action: 'delete', name }, `已删除声纹「${name}」`);
        });
        row.append(info, delBtn);
        list.appendChild(row);
      }
      profBlock.appendChild(list);
    } else {
      profBlock.appendChild(el('div', 'dt-empty', '暂未录入声纹 — 对小机器人说「记住我的声音，我是爸爸」即可录入。'));
    }
    body.appendChild(profBlock);

    const filtBlock = el('div', 'dt-section');
    const filtHead = el('div', 'dt-section-head');
    const items = vp.recentFiltered.slice(0, MAX_FILTERED_ITEMS);
    filtHead.append(el('span', 'dt-section-title', '最近被拦截 / 过滤记录'), el('span', 'dt-section-meta', `${items.length} 条`));
    filtBlock.appendChild(filtHead);
    if (items.length > 0) {
      const list = el('div', 'dvp-filtered-list');
      for (const item of items) {
        const rawKind = String(item?.kind || '').trim().toLowerCase();
        const rawReason = String(item?.reason || item?.type || rawKind).trim().toLowerCase();
        const isVpBlock = rawKind === 'voiceprint_drop' || rawReason.includes('voiceprint') || rawReason.includes('speaker') || rawReason.includes('threshold') || rawReason.includes('stranger') || rawReason.includes('enrolled');
        const row = el('div', 'dvp-filtered-row');
        const top = el('div', 'dvp-filtered-top');
        top.append(
          el('span', 'dvp-filtered-time', formatTimeHms(item?.ts || item?.at || item?.timestamp)),
          el('span', `dt-chip${isVpBlock ? ' is-warn' : ''}`, isVpBlock ? '声纹拦截' : '噪声过滤'),
        );
        const scoreVal = typeof item?.score === 'number' && Number.isFinite(item.score) ? item.score : null;
        const thVal = typeof item?.threshold === 'number' && Number.isFinite(item.threshold)
          ? item.threshold
          : (typeof item?.minScore === 'number' && Number.isFinite(item.minScore) ? item.minScore : vp.minScore);
        if (scoreVal !== null) {
          const scoreLabel = thVal !== null ? `${formatScore(scoreVal)} < ${formatScore(thVal)}` : formatScore(scoreVal);
          top.appendChild(el('span', 'dvp-filtered-score', scoreLabel));
        }
        row.appendChild(top);
        const preview = truncateText(item?.transcriptPreview || item?.text || item?.transcript || item?.preview || '');
        if (preview) row.appendChild(el('div', 'dvp-filtered-preview', preview));
        list.appendChild(row);
      }
      filtBlock.appendChild(list);
    } else {
      filtBlock.appendChild(el('div', 'dt-empty', '暂无拦截记录'));
    }
    body.appendChild(filtBlock);

    section.appendChild(body);
    return section;
  }

  window.DeviceVoiceprintUi = {
    renderVoiceprintSection,
    renderE2eWaterfall,
    renderSpeakerPill,
    renderAsrHealthBadge,
  };
})();

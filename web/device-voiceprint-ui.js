(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const WATERFALL_VIEW_W = 320;
  const WATERFALL_VIEW_H = 14;
  const MAX_FILTERED_ITEMS = 8;
  const MAX_PREVIEW_LEN = 48;
  const MAX_PROFILE_NAME_LEN = 32;
  const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

  const POLICY_SPECS = Object.freeze([
    { id: 'off', label: '关闭' },
    { id: 'tag', label: '仅标注' },
    { id: 'enrolled_only', label: '严格过滤' },
  ]);

  const ONNX_THRESHOLD_SPECS = Object.freeze([
    { value: 0.40, label: '0.40 宽松' },
    { value: 0.48, label: '0.48 标准' },
    { value: 0.56, label: '0.56 严格' },
    { value: 0.65, label: '0.65 极严' },
  ]);

  const SPECTRAL_THRESHOLD_SPECS = Object.freeze([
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

  const voiceprintOpenState = new Map();

  function renderVoiceprintSection({ diagnostics = null, deviceId = '', defaultOpen = false, onCommand = null, onRefresh = null, isBusy = false } = {}) {
    const vp = resolveVoiceprintData(diagnostics);
    const validProfiles = vp.profiles
      .map((p) => ({
        id: String(p?.id || '').trim(),
        name: String(p?.name || p?.id || '').trim(),
        samples: Math.max(1, Number(p?.sampleCount ?? p?.samples) || 1),
        prototypeCount: Math.max(1, Number(p?.prototypeCount) || 1),
        autoSamples: Math.max(0, Number(p?.autoSamples) || 0),
      }))
      .filter((p) => p.name);
    const policyLabel = POLICY_SPECS.find((p) => p.id === vp.gatePolicy)?.label || '仅标注';
    const section = el('details', 'dt-telemetry dvp-details');
    section.dataset.voiceprintSection = '1';
    const stateKey = String(deviceId || 'default');
    const savedOpen = voiceprintOpenState.get(stateKey);
    section.open = savedOpen !== undefined ? savedOpen : Boolean(defaultOpen);
    section.addEventListener('toggle', () => { voiceprintOpenState.set(stateKey, section.open); });

    const summary = el('summary', 'dt-telemetry-summary', `声纹管理 · ${policyLabel} · ${validProfiles.length} 人`);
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
    const thresholdSpecs = vp.isOnnx ? ONNX_THRESHOLD_SPECS : SPECTRAL_THRESHOLD_SPECS;
    for (const spec of thresholdSpecs) {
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
    if (vp.isOnnx && vp.minScore !== null && vp.minScore >= 0.65) {
      body.appendChild(el('div', 'dvp-inline-hint is-error', `当前 ONNX 阈值 ${formatScore(vp.minScore)} 偏高，远场/短句容易误拒，建议切换为 0.48 标准。`));
    }

    const profBlock = el('div', 'dt-section');
    const profHead = el('div', 'dt-section-head');
    profHead.append(el('span', 'dt-section-title', '已录入声纹'), el('span', 'dt-section-meta', `${validProfiles.length} 个`));
    profBlock.appendChild(profHead);
    if (validProfiles.length > 0) {
      const list = el('div', 'dvp-profile-list');
      for (const p of validProfiles) {
        const { id, name, samples, prototypeCount, autoSamples } = p;
        const sourceRef = id || name;
        const otherProfiles = validProfiles.filter((other) => other !== p);
        const item = el('div', 'dvp-profile-item');
        const row = el('div', 'dvp-profile-row');
        const info = el('div', 'dvp-profile-info');
        const metaParts = [`${samples} 条样本`];
        if (prototypeCount > 1) metaParts.push(`${prototypeCount} 簇`);
        if (autoSamples > 0) metaParts.push(`自学习 +${autoSamples}`);
        info.append(el('span', 'dvp-profile-name', name), el('span', 'dvp-profile-meta', metaParts.join(' · ')));
        const actions = el('div', 'dvp-profile-actions');

        const renameBtn = el('button', 'dvp-act-btn', '改名');
        renameBtn.type = 'button';
        renameBtn.disabled = Boolean(isBusy);
        renameBtn.dataset.vpRenameBtn = name;
        renameBtn.setAttribute('aria-expanded', 'false');
        actions.appendChild(renameBtn);

        let mergeBtn = null;
        let mergeForm = null;
        if (otherProfiles.length > 0) {
          mergeBtn = el('button', 'dvp-act-btn', '合并');
          mergeBtn.type = 'button';
          mergeBtn.disabled = Boolean(isBusy);
          mergeBtn.dataset.vpMergeBtn = name;
          mergeBtn.setAttribute('aria-expanded', 'false');
          actions.appendChild(mergeBtn);
        }

        const delBtn = el('button', 'dvp-del-btn', '删除');
        delBtn.type = 'button';
        delBtn.disabled = Boolean(isBusy);
        delBtn.dataset.vpDeleteName = name;
        delBtn.addEventListener('click', () => {
          void runVpCmd({ action: 'delete', name }, `已删除声纹「${name}」`);
        });
        actions.appendChild(delBtn);
        row.append(info, actions);
        item.appendChild(row);

        const renameForm = el('div', 'dvp-inline-form');
        renameForm.hidden = true;
        renameForm.dataset.vpRenameForm = name;
        const renameRow = el('div', 'dvp-inline-row');
        const renameInput = el('input', 'dvp-inline-input');
        renameInput.type = 'text';
        renameInput.maxLength = MAX_PROFILE_NAME_LEN;
        renameInput.value = name;
        renameInput.placeholder = `输入新名称（最多 ${MAX_PROFILE_NAME_LEN} 字）`;
        renameInput.disabled = Boolean(isBusy);
        renameInput.dataset.vpRenameInput = name;
        renameInput.setAttribute('aria-label', `重命名声纹 ${name}`);
        const renameConfirmBtn = el('button', 'dvp-act-btn is-primary', '保存');
        renameConfirmBtn.type = 'button';
        renameConfirmBtn.disabled = Boolean(isBusy);
        renameConfirmBtn.dataset.vpRenameConfirm = name;
        const renameCancelBtn = el('button', 'dvp-act-btn', '取消');
        renameCancelBtn.type = 'button';
        renameCancelBtn.dataset.vpRenameCancel = name;
        renameRow.append(renameInput, renameConfirmBtn, renameCancelBtn);
        const renameHint = el('div', 'dvp-inline-hint');
        renameHint.hidden = true;
        renameHint.dataset.vpRenameHint = name;
        renameForm.append(renameRow, renameHint);
        item.appendChild(renameForm);

        const closeForms = () => {
          renameForm.hidden = true;
          renameBtn.setAttribute('aria-expanded', 'false');
          if (mergeForm && mergeBtn) {
            mergeForm.hidden = true;
            mergeBtn.setAttribute('aria-expanded', 'false');
          }
        };

        const evaluateRenameInput = () => {
          const raw = String(renameInput.value ?? '');
          if (CONTROL_CHAR_RE.test(raw)) return { ok: false, error: '名称不能包含换行或非法空白' };
          const clean = raw.trim();
          if (!clean) return { ok: false, error: `请输入 1–${MAX_PROFILE_NAME_LEN} 个字符的名称` };
          if (clean.length > MAX_PROFILE_NAME_LEN) return { ok: false, error: `名称不能超过 ${MAX_PROFILE_NAME_LEN} 个字符` };
          if (clean === name) return { ok: false, error: '请输入新的名称' };
          const conflict = otherProfiles.find((o) => o.name.toLowerCase() === clean.toLowerCase());
          if (conflict) return { ok: true, mode: 'merge', target: conflict };
          return { ok: true, mode: 'rename', newName: clean };
        };

        const syncRenameHint = () => {
          const res = evaluateRenameInput();
          if (res.ok && res.mode === 'merge') {
            renameHint.hidden = false;
            renameHint.classList.remove('is-error');
            renameHint.textContent = `已存在「${res.target.name}」，确认后将合并样本（共 ${samples + res.target.samples} 条）`;
            renameConfirmBtn.textContent = '合并';
          } else {
            renameHint.hidden = true;
            renameHint.classList.remove('is-error');
            renameHint.textContent = '';
            renameConfirmBtn.textContent = '保存';
          }
        };

        const submitRename = () => {
          const res = evaluateRenameInput();
          if (!res.ok) {
            renameHint.hidden = false;
            renameHint.classList.add('is-error');
            renameHint.textContent = res.error;
            return;
          }
          closeForms();
          if (res.mode === 'merge') {
            const targetRef = res.target.id || res.target.name;
            void runVpCmd({ action: 'merge', source: sourceRef, target: targetRef }, `已将声纹「${name}」合并到「${res.target.name}」`);
          } else {
            const payload = id ? { action: 'rename', id, name, newName: res.newName } : { action: 'rename', name, newName: res.newName };
            void runVpCmd(payload, `已将声纹「${name}」改名为「${res.newName}」`);
          }
        };

        renameInput.addEventListener('input', syncRenameHint);
        renameInput.addEventListener('keydown', (evt) => {
          if (evt?.key === 'Enter') {
            evt.preventDefault?.();
            submitRename();
          } else if (evt?.key === 'Escape') {
            closeForms();
          }
        });
        renameConfirmBtn.addEventListener('click', submitRename);
        renameCancelBtn.addEventListener('click', closeForms);
        renameBtn.addEventListener('click', () => {
          const willOpen = renameForm.hidden;
          closeForms();
          if (willOpen) {
            renameInput.value = name;
            syncRenameHint();
            renameForm.hidden = false;
            renameBtn.setAttribute('aria-expanded', 'true');
            if (typeof renameInput.focus === 'function') renameInput.focus();
          }
        });

        if (mergeBtn && otherProfiles.length > 0) {
          mergeForm = el('div', 'dvp-inline-form');
          mergeForm.hidden = true;
          mergeForm.dataset.vpMergeForm = name;
          const mergeRow = el('div', 'dvp-inline-row');
          mergeRow.appendChild(el('span', 'dvp-inline-label', '合并到'));
          const mergeSelect = el('select', 'device-select dvp-inline-select');
          mergeSelect.disabled = Boolean(isBusy);
          mergeSelect.dataset.vpMergeTarget = name;
          mergeSelect.setAttribute('aria-label', `将声纹 ${name} 合并到目标声纹`);
          for (const other of otherProfiles) {
            const opt = el('option', '', `${other.name}（${other.samples} 条样本）`);
            opt.value = other.id || other.name;
            mergeSelect.appendChild(opt);
          }
          mergeSelect.value = otherProfiles[0].id || otherProfiles[0].name;
          const mergeConfirmBtn = el('button', 'dvp-act-btn is-primary', '确认合并');
          mergeConfirmBtn.type = 'button';
          mergeConfirmBtn.disabled = Boolean(isBusy);
          mergeConfirmBtn.dataset.vpMergeConfirm = name;
          const mergeCancelBtn = el('button', 'dvp-act-btn', '取消');
          mergeCancelBtn.type = 'button';
          mergeCancelBtn.dataset.vpMergeCancel = name;
          mergeRow.append(mergeSelect, mergeConfirmBtn, mergeCancelBtn);
          const mergeHint = el('div', 'dvp-inline-hint');
          mergeHint.dataset.vpMergeHint = name;
          const getSelectedTarget = () => otherProfiles.find((o) => (o.id || o.name) === mergeSelect.value) || otherProfiles[0];
          const syncMergeHint = () => {
            const tgt = getSelectedTarget();
            if (!tgt) return;
            mergeHint.textContent = `合并后保留「${tgt.name}」，共 ${samples + tgt.samples} 条样本`;
          };
          syncMergeHint();
          mergeSelect.addEventListener('change', syncMergeHint);
          mergeConfirmBtn.addEventListener('click', () => {
            const tgt = getSelectedTarget();
            if (!tgt) return;
            closeForms();
            void runVpCmd({ action: 'merge', source: sourceRef, target: tgt.id || tgt.name }, `已将声纹「${name}」合并到「${tgt.name}」`);
          });
          mergeCancelBtn.addEventListener('click', closeForms);
          mergeBtn.addEventListener('click', () => {
            const willOpen = mergeForm.hidden;
            closeForms();
            if (willOpen) {
              syncMergeHint();
              mergeForm.hidden = false;
              mergeBtn.setAttribute('aria-expanded', 'true');
            }
          });
          mergeForm.append(mergeRow, mergeHint);
          item.appendChild(mergeForm);
        }

        list.appendChild(item);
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

  const RESET_REASON_ZH = Object.freeze({
    poweron: '上电',
    ext: '外部复位',
    sw: '软重启',
    panic: '异常崩溃',
    int_wdt: '中断看门狗',
    task_wdt: '任务看门狗',
    wdt: '看门狗',
    deepsleep: '深睡唤醒',
    brownout: '欠压',
    sdio: 'SDIO',
    usb: 'USB',
    jtag: 'JTAG',
    efuse: 'eFuse',
    pwr_glitch: '电源毛刺',
    cpu_lockup: 'CPU 锁死',
    unknown: '未知',
  });

  function formatUptimeS(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '—';
    const s = Math.round(sec);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  }

  function renderHardwareHealthSection(hw) {
    if (!hw || typeof hw !== 'object') return null;
    const diag = hw.diagnosis && typeof hw.diagnosis === 'object' ? hw.diagnosis : null;
    const diagStatus = String(diag?.status || 'unknown').trim().toLowerCase();
    const diagLabel = String(diag?.label || (diagStatus === 'ok' ? '硬件与网络健康' : '待采集')).trim();
    const diagSummary = String(diag?.summary || '').trim();
    const badgeMod = diagStatus === 'critical' ? ' is-tripped' : (diagStatus === 'warn' ? ' is-degraded' : (diagStatus === 'ok' ? ' is-healthy' : ''));

    const section = el('div', 'dt-section');
    section.dataset.hardwareHealthSection = '1';
    if (diag?.code) section.dataset.hardwareHealthCode = String(diag.code);

    const head = el('div', 'dt-section-head');
    head.append(
      el('span', 'dt-section-title', '硬件与连接健康（Wi-Fi · 电量 · 复位）'),
      el('span', `dt-chip dvp-asr-badge${badgeMod}`, diagLabel),
    );
    section.appendChild(head);

    if (diagSummary) {
      const updated = hw.updatedAt ? ` · ${formatTimeHms(hw.updatedAt)}` : '';
      section.appendChild(el('div', `dt-status${diagStatus === 'critical' ? ' is-error' : ''}`, `${diagSummary}${updated}`));
    }

    const grid = el('div', 'dt-stat-grid');
    const makeTile = (label, value, sub) => {
      const tile = el('div', 'dt-stat-tile');
      tile.append(el('span', 'dt-stat-label', label), el('span', 'dt-stat-value', value));
      if (sub) tile.appendChild(el('span', 'dt-stat-sub', sub));
      return tile;
    };

    const rssiVal = typeof hw.wifiRssi === 'number' && Number.isFinite(hw.wifiRssi)
      ? `${Math.round(hw.wifiRssi)} dBm`
      : (hw.wifiSignal ? String(hw.wifiSignal) : '—');
    const wifiSubParts = [];
    if (typeof hw.wifiChannel === 'number' && Number.isFinite(hw.wifiChannel)) wifiSubParts.push(`CH${Math.round(hw.wifiChannel)}`);
    if (typeof hw.lanPingRttMs === 'number' && Number.isFinite(hw.lanPingRttMs)) wifiSubParts.push(`Ping ${Math.round(hw.lanPingRttMs)}ms`);
    if (typeof hw.lanPingLossPct === 'number' && Number.isFinite(hw.lanPingLossPct)) wifiSubParts.push(`丢包 ${Math.round(hw.lanPingLossPct)}%`);

    const batVal = typeof hw.batteryLevel === 'number' && Number.isFinite(hw.batteryLevel) ? `${Math.round(hw.batteryLevel)}%` : '—';
    const batSub = hw.batteryCharging === true
      ? '充电中'
      : (hw.batteryDischarging === true ? '电池放电' : (hw.batteryCharging === false ? '未充电' : '待采样'));

    const rrKey = String(hw.resetReason || '').trim().toLowerCase();
    const rrZh = RESET_REASON_ZH[rrKey] || '';
    const rrVal = rrKey ? (rrZh ? `${rrKey} (${rrZh})` : rrKey) : '—';
    const rrSubParts = [];
    if (typeof hw.uptimeS === 'number' && Number.isFinite(hw.uptimeS)) rrSubParts.push(`运行 ${formatUptimeS(hw.uptimeS)}`);
    if (typeof hw.minFreeHeap === 'number' && Number.isFinite(hw.minFreeHeap)) rrSubParts.push(`最小堆 ${Math.round(hw.minFreeHeap / 1024)}KB`);

    const c = hw.counts24h && typeof hw.counts24h === 'object' ? hw.counts24h : {};
    const otaChecks = Number(c.otaChecks) || 0;
    const pingTimeouts = Number(c.pingTimeouts) || 0;
    const abnormalDisconnects = Number(c.abnormalDisconnects) || 0;

    grid.append(
      makeTile('Wi-Fi 信号', rssiVal, wifiSubParts.join(' · ') || '待采样'),
      makeTile('供电 / 电量', batVal, batSub),
      makeTile('上次复位', rrVal, rrSubParts.join(' · ') || '需新固件 OTA'),
      makeTile('24h 断链重连', `OTA ${otaChecks} · 断链 ${pingTimeouts + abnormalDisconnects}`, `半开超时 ${pingTimeouts} · 异常断开 ${abnormalDisconnects}`),
    );
    section.appendChild(grid);
    return section;
  }

  function formatDurationCompactMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    return `${(s / 3600).toFixed(1)}h`;
  }

  const RELAY_RECOVERY_ZH = Object.freeze({
    network_or_sleep: '网络/休眠（进程未崩溃）',
    program_crash: '程序崩溃重启',
    hot_update: '热更新切换',
    process_restarted: '进程重启',
  });

  function renderAvailabilitySection(avail) {
    if (!avail || typeof avail !== 'object') return null;
    const relay = avail.relay && typeof avail.relay === 'object' ? avail.relay : null;
    const robot = avail.robot && typeof avail.robot === 'object' ? avail.robot : null;
    const attr = avail.primaryAttribution && typeof avail.primaryAttribution === 'object' ? avail.primaryAttribution : null;
    if (!relay && !robot) return null;

    const cat = String(attr?.category || 'unknown').trim().toLowerCase();
    const badgeMod = (cat === 'program' || cat === 'power')
      ? ' is-tripped'
      : ((cat === 'network' || cat === 'relay') ? ' is-degraded' : (cat === 'healthy' ? ' is-healthy' : ''));
    const attrLabel = String(attr?.label || '待观测').trim();

    const section = el('div', 'dt-section');
    section.dataset.availabilitySection = '1';
    section.dataset.availabilityCategory = cat;

    const head = el('div', 'dt-section-head');
    head.append(
      el('span', 'dt-section-title', '24h 在线率与程序/网络归因'),
      el('span', `dt-chip dvp-asr-badge${badgeMod}`, attrLabel),
    );
    section.appendChild(head);

    if (attr?.summary) {
      section.appendChild(el('div', `dt-status${(cat === 'program' || cat === 'power') ? ' is-error' : ''}`, attr.summary));
    }

    const grid = el('div', 'dt-stat-grid');
    const makeTile = (label, value, sub) => {
      const tile = el('div', 'dt-stat-tile');
      tile.append(el('span', 'dt-stat-label', label), el('span', 'dt-stat-value', value));
      if (sub) tile.appendChild(el('span', 'dt-stat-sub', sub));
      return tile;
    };

    const relayPct = typeof relay?.onlinePct24h === 'number' && Number.isFinite(relay.onlinePct24h) ? `${relay.onlinePct24h.toFixed(1)}%` : '—';
    const relayObs = formatDurationCompactMs(relay?.observedWindowMs);
    const relayOffCnt = Number(relay?.offlineCount24h) || 0;
    const relaySub = relayOffCnt > 0
      ? `已观测 ${relayObs} · 离线 ${relayOffCnt} 次 (${formatDurationCompactMs(relay?.offlineMs24h)})`
      : `已观测 ${relayObs} · 0 次离线`;

    const rc = relay?.counts24h && typeof relay.counts24h === 'object' ? relay.counts24h : {};
    const cNet = Number(rc.networkOrSleep) || 0;
    const cCrash = Number(rc.programCrash) || 0;
    const cHot = Number(rc.hotUpdate) || 0;
    const cRestart = Number(rc.processRestarted) || 0;

    const robotPct = typeof robot?.reachablePct24h === 'number' && Number.isFinite(robot.reachablePct24h) ? `${robot.reachablePct24h.toFixed(1)}%` : '—';
    const connPct = typeof robot?.connectedPct24h === 'number' && Number.isFinite(robot.connectedPct24h) ? `${robot.connectedPct24h.toFixed(1)}%` : '—';
    const robotOffCnt = Number(robot?.offlineCount24h) || 0;
    const robotSub = `WS 连接 ${connPct} · 离线 ${robotOffCnt} 次`;

    const stateLabel = robot?.currentState === 'connected' ? '在线对话' : (robot?.currentState === 'standby_reachable' ? 'Wi-Fi 待机' : (robot?.currentState === 'offline' ? '不可达/离线' : '待采样'));

    grid.append(
      makeTile('中继 24h 在线率', relayPct, relaySub),
      makeTile('中继掉线归因', `网络 ${cNet} · 崩溃 ${cCrash}`, `热更新 ${cHot} · 重启 ${cRestart}`),
      makeTile('机器人 24h 可达率', robotPct, robotSub),
      makeTile('当前状态 / 归因', attrLabel, `硬件：${stateLabel}`),
    );
    section.appendChild(grid);

    const lr = relay?.lastRecovery;
    if (lr && typeof lr === 'object') {
      const reasonText = RELAY_RECOVERY_ZH[lr.reason] || lr.reason || '已恢复';
      const durText = lr.offlineDurationMs > 0 ? `离线 ${formatDurationCompactMs(lr.offlineDurationMs)} · ` : '';
      const timeText = lr.recoveredAt ? formatTimeHms(lr.recoveredAt) : '';
      const row = el('div', `dt-row-item${lr.reason === 'program_crash' ? ' is-error' : ''}`);
      row.append(
        el('span', 'dt-row-name', `最近中继恢复：${reasonText}`),
        el('span', 'dt-row-metrics', `${durText}${timeText}`),
      );
      section.appendChild(row);
    }

    return section;
  }

  window.DeviceVoiceprintUi = {
    renderVoiceprintSection,
    renderHardwareHealthSection,
    renderAvailabilitySection,
    renderE2eWaterfall,
    renderSpeakerPill,
    renderAsrHealthBadge,
  };
})();

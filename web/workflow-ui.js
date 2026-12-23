(() => {
  'use strict';

  const COPY = {
    sectionTitle: ['Workflows', '工作流编排'],
    needsInputBadge: ['Needs input', '需要确认'],
    raiseAndResume: ['Raise limit & resume', '提高上限并续跑'],
    resumingAction: ['Resuming…', '正在续跑…'],
    newLimitLabel: ['New limit', '新上限'],
    currentLimit: ['Current', '当前上限'],
    observedValue: ['Observed', '已用'],
    invalidLimit: ['Enter a valid positive number.', '请输入有效的正数。'],
    resumeFailed: ['Could not resume workflow.', '续跑工作流失败。'],
    noPhases: ['No phases reported yet.', '暂无阶段信息。'],
    status: {
      running: ['Running', '运行中'],
      limit_reached: ['Limit Reached', '已达上限'],
      resuming: ['Resuming', '正在续跑'],
      completed: ['Completed', '已完成'],
      failed: ['Failed', '已失败'],
      cancelled: ['Cancelled', '已取消'],
      paused: ['Paused', '已暂停'],
      pending: ['Pending', '等待中'],
    },
    limitKey: {
      maxTotalSubagents: ['Max total subagents', '最大子代理总数'],
      maxConcurrentSubagents: ['Max concurrent subagents', '最大并发子代理数'],
      timeoutSeconds: ['Timeout (s)', '超时时间（秒）'],
      maxAiCredits: ['Max AI credits', '最大 AI 额度'],
    },
  };

  const runsByProject = new Map();
  const fetchedProjects = new Set();
  const pendingFetches = new Map();
  const draftInputs = new Map();
  const mounts = new Map();

  const getLang = (override) => ((override || window.SidebarI18n?.getLanguage?.() || 'zh') === 'en' ? 'en' : 'zh');
  const textFor = (key, lang) => (COPY[key] ? COPY[key][lang === 'en' ? 0 : 1] : key);
  const statusLabel = (status, lang) => {
    const normalized = normalizeStatus(status);
    return COPY.status[normalized] ? COPY.status[normalized][lang === 'en' ? 0 : 1] : normalized;
  };
  const limitKeyLabel = (key, lang) => (COPY.limitKey[key] ? COPY.limitKey[key][lang === 'en' ? 0 : 1] : String(key || 'limit'));

  function normalizeStatus(raw) {
    const value = String(raw || 'pending').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (value === 'canceled') return 'cancelled';
    if (value === 'done' || value === 'succeeded' || value === 'success') return 'completed';
    if (value === 'error') return 'failed';
    return COPY.status[value] ? value : 'pending';
  }

  function normalizePhaseStatus(phase, idx, currentPhase, runStatus) {
    const raw = String(phase?.status || phase?.state || '').trim().toLowerCase();
    if (raw === 'completed' || raw === 'done' || raw === 'succeeded') return 'completed';
    if (raw === 'active' || raw === 'running' || raw === 'in_progress') return 'active';
    if (raw === 'paused' || raw === 'limit_reached' || raw === 'waiting') return 'paused';
    if (raw === 'failed' || raw === 'error') return 'failed';
    if (raw === 'pending' || raw === 'queued') return 'pending';
    if (typeof currentPhase === 'number') {
      if (idx < currentPhase) return 'completed';
      if (idx === currentPhase) {
        if (runStatus === 'limit_reached' || runStatus === 'paused') return 'paused';
        if (runStatus === 'failed') return 'failed';
        if (runStatus === 'completed') return 'completed';
        return 'active';
      }
      return 'pending';
    }
    if (currentPhase && (phase?.id === currentPhase || phase?.title === currentPhase)) {
      return runStatus === 'limit_reached' ? 'paused' : runStatus === 'failed' ? 'failed' : 'active';
    }
    return runStatus === 'completed' ? 'completed' : 'pending';
  }

  function normalizeLimitReached(run) {
    const lr = run.limitReached;
    if (!lr || typeof lr !== 'object') return null;
    const limitKey = lr.limitKey || lr.key || lr.limit || 'maxTotalSubagents';
    const currentValue = Number.isFinite(Number(lr.currentValue ?? lr.limit ?? run.limits?.[limitKey]))
      ? Number(lr.currentValue ?? lr.limit ?? run.limits?.[limitKey])
      : null;
    const observedValue = Number.isFinite(Number(lr.observedValue ?? lr.observed ?? lr.actual))
      ? Number(lr.observedValue ?? lr.observed ?? lr.actual)
      : null;
    const suggestedRaw = lr.suggestedValue ?? lr.suggested;
    const fallbackSuggested = Math.max(1, Math.ceil((Math.max(currentValue || 0, observedValue || 0) || 1) * 1.5));
    const suggestedValue = Number.isFinite(Number(suggestedRaw)) && Number(suggestedRaw) > 0
      ? Number(suggestedRaw)
      : fallbackSuggested;
    return {
      limitKey: String(limitKey),
      currentValue,
      observedValue,
      suggestedValue,
      message: typeof lr.message === 'string' ? lr.message : '',
    };
  }

  function normalizeRun(raw, fallbackProjectId = '') {
    if (!raw || typeof raw !== 'object') return null;
    const runId = String(raw.runId || raw.id || '').trim();
    const projectId = String(raw.projectId || fallbackProjectId || '').trim();
    if (!runId || !projectId) return null;
    const status = normalizeStatus(raw.status);
    const phases = Array.isArray(raw.phases)
      ? raw.phases.map((phase, idx) => ({
          id: String(phase?.id || `phase-${idx}`),
          title: String(phase?.title || phase?.name || `Phase ${idx + 1}`),
          detail: typeof phase?.detail === 'string' ? phase.detail : (typeof phase?.message === 'string' ? phase.message : ''),
          status: normalizePhaseStatus(phase, idx, raw.currentPhase, status),
        }))
      : [];
    return {
      runId,
      projectId,
      workflowName: String(raw.workflowName || raw.name || 'Workflow'),
      status,
      phases,
      currentPhase: raw.currentPhase ?? null,
      limits: raw.limits && typeof raw.limits === 'object' ? { ...raw.limits } : {},
      limitReached: normalizeLimitReached(raw),
      summary: typeof raw.summary === 'string' ? raw.summary : '',
      error: typeof raw.error === 'string' ? raw.error : '',
      updatedAt: String(raw.updatedAt || raw.createdAt || new Date().toISOString()),
    };
  }

  function sortRuns(runs) {
    const rank = (status) => (status === 'limit_reached' ? 0 : status === 'running' || status === 'resuming' ? 1 : 2);
    return [...runs].sort((a, b) => rank(a.status) - rank(b.status) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async function callApi(apiFetch, url, options) {
    const fn = typeof apiFetch === 'function' ? apiFetch : (u, o) => fetch(u, { credentials: 'same-origin', ...o });
    const res = await fn(url, options);
    if (res && typeof res.json === 'function' && 'ok' in res) {
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || body?.message || `HTTP ${res.status}`);
      return body;
    }
    return res;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
    return node;
  }

  function pruneMounts() {
    for (const [section] of mounts) {
      if (!section.isConnected) mounts.delete(section);
    }
  }

  function notifyBadges(projectId) {
    pruneMounts();
    for (const ctx of mounts.values()) {
      if (ctx.projectId === projectId) ctx.onBadgeChange?.();
    }
    window.HubProjects?.updateBadge?.();
  }

  function renderProjectMounts(projectId) {
    pruneMounts();
    for (const ctx of mounts.values()) {
      if (ctx.projectId === projectId) renderSection(ctx);
    }
  }

  function buildApprovalCard(run, ctx, lang) {
    const lr = run.limitReached || {
      limitKey: 'maxTotalSubagents',
      currentValue: null,
      observedValue: null,
      suggestedValue: 10,
      message: '',
    };
    const draftKey = `${run.runId}:${lr.limitKey}`;
    const card = el('article', 'wf-approval-card');
    card.setAttribute('aria-label', `${textFor('needsInputBadge', lang)} · ${run.workflowName}`);

    const head = el('div', 'wf-approval-head');
    head.append(
      el('span', 'wf-needs-input-pill', textFor('needsInputBadge', lang)),
      el('strong', 'wf-approval-title', run.workflowName),
      el('code', 'wf-run-id', run.runId),
    );

    const meta = el('div', 'wf-approval-meta');
    meta.append(el('span', 'wf-limit-name', limitKeyLabel(lr.limitKey, lang)));
    if (lr.currentValue !== null) {
      meta.append(el('span', 'wf-limit-stat', `${textFor('currentLimit', lang)}: ${lr.currentValue}`));
    }
    if (lr.observedValue !== null) {
      meta.append(el('span', 'wf-limit-stat', `${textFor('observedValue', lang)}: ${lr.observedValue}`));
    }

    const controls = el('div', 'wf-approval-controls');
    const inputId = `wf-limit-${run.runId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const fieldWrap = el('label', 'wf-limit-field');
    fieldWrap.htmlFor = inputId;
    fieldWrap.append(el('span', 'wf-limit-field-label', textFor('newLimitLabel', lang)));

    const input = document.createElement('input');
    input.id = inputId;
    input.type = 'number';
    input.className = 'wf-limit-input';
    input.min = '1';
    input.step = lr.limitKey === 'maxAiCredits' ? 'any' : '1';
    input.inputMode = lr.limitKey === 'maxAiCredits' ? 'decimal' : 'numeric';
    input.value = draftInputs.has(draftKey) ? draftInputs.get(draftKey) : String(lr.suggestedValue);
    input.addEventListener('input', () => { draftInputs.set(draftKey, input.value); });
    fieldWrap.append(input);

    const resumeBtn = el('button', 'wf-resume-btn', textFor('raiseAndResume', lang));
    resumeBtn.type = 'button';

    const errorEl = el('p', 'wf-card-error');
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;

    resumeBtn.addEventListener('click', async () => {
      const nextValue = Number(input.value);
      if (!Number.isFinite(nextValue) || nextValue <= 0) {
        errorEl.textContent = textFor('invalidLimit', lang);
        errorEl.hidden = false;
        input.focus();
        return;
      }
      errorEl.hidden = true;
      resumeBtn.disabled = true;
      input.disabled = true;
      resumeBtn.textContent = textFor('resumingAction', lang);
      try {
        const url = `/api/projects/${encodeURIComponent(ctx.projectId)}/workflows/${encodeURIComponent(run.runId)}/resume`;
        const data = await callApi(ctx.apiFetch, url, {
          method: 'POST',
          body: JSON.stringify({ limits: { [lr.limitKey]: nextValue } }),
        });
        draftInputs.delete(draftKey);
        const updated = data?.run || (data?.runId ? data : {
          ...run,
          status: 'resuming',
          limits: { ...run.limits, [lr.limitKey]: nextValue },
          limitReached: null,
          updatedAt: new Date().toISOString(),
        });
        applyLiveUpdate({ ...updated, projectId: updated.projectId || ctx.projectId });
      } catch (error) {
        errorEl.textContent = error?.message || textFor('resumeFailed', lang);
        errorEl.hidden = false;
        resumeBtn.disabled = false;
        input.disabled = false;
        resumeBtn.textContent = textFor('raiseAndResume', lang);
      }
    });

    controls.append(fieldWrap, resumeBtn);
    card.append(head, meta);
    if (lr.message || run.error) {
      card.append(el('p', 'wf-approval-note', lr.message || run.error));
    }
    card.append(controls, errorEl);
    return card;
  }

  function phaseSymbol(phaseStatus) {
    if (phaseStatus === 'completed') return '✓';
    if (phaseStatus === 'paused') return '!';
    if (phaseStatus === 'failed') return '×';
    return '';
  }

  function buildWaterfallCard(run, lang) {
    const card = el('article', `wf-run-card is-${run.status}`);
    const head = el('div', 'wf-run-head');
    const titleWrap = el('div', 'wf-run-title-wrap');
    titleWrap.append(
      el('strong', 'wf-run-name', run.workflowName),
      el('code', 'wf-run-id', run.runId),
    );
    head.append(titleWrap, el('span', `wf-status-pill is-${run.status}`, statusLabel(run.status, lang)));
    card.append(head);

    if (run.summary) card.append(el('p', 'wf-run-summary', run.summary));
    if (run.error && run.status !== 'limit_reached') card.append(el('p', 'wf-run-error', run.error));

    if (!run.phases.length) {
      card.append(el('p', 'wf-empty-phases', textFor('noPhases', lang)));
      return card;
    }

    const list = el('ol', 'wf-waterfall');
    for (const phase of run.phases) {
      const item = el('li', `wf-phase is-${phase.status}`);
      const dot = el('span', `wf-phase-dot is-${phase.status}`, phaseSymbol(phase.status));
      dot.setAttribute('aria-hidden', 'true');
      const body = el('div', 'wf-phase-body');
      body.append(el('span', 'wf-phase-title', phase.title));
      if (phase.detail) body.append(el('span', 'wf-phase-detail', phase.detail));
      item.append(dot, body);
      list.append(item);
    }
    card.append(list);
    return card;
  }

  function renderSection(ctx) {
    const { section, projectId } = ctx;
    const lang = getLang(ctx.lang);
    const runs = runsByProject.get(projectId) || [];
    if (!runs.length) {
      section.hidden = true;
      section.textContent = '';
      return;
    }

    section.hidden = false;
    section.textContent = '';

    const header = el('div', 'wf-section-header');
    header.append(
      el('h3', 'wf-section-title', textFor('sectionTitle', lang)),
      el('span', 'wf-section-count', String(runs.length)),
    );
    section.append(header);

    const limitRuns = runs.filter((run) => run.status === 'limit_reached');
    if (limitRuns.length) {
      const approvals = el('div', 'wf-approvals-group');
      for (const run of limitRuns) approvals.append(buildApprovalCard(run, ctx, lang));
      section.append(approvals);
    }

    const runsGroup = el('div', 'wf-runs-group');
    for (const run of runs) runsGroup.append(buildWaterfallCard(run, lang));
    section.append(runsGroup);
  }

  async function fetchRuns(projectId, apiFetch) {
    const pid = String(projectId || '').trim();
    if (!pid) return [];
    if (pendingFetches.has(pid)) return pendingFetches.get(pid);
    const promise = (async () => {
      try {
        const data = await callApi(apiFetch, `/api/projects/${encodeURIComponent(pid)}/workflows`);
        const rawList = Array.isArray(data) ? data : (Array.isArray(data?.runs) ? data.runs : (Array.isArray(data?.items) ? data.items : []));
        const normalized = sortRuns(rawList.map((item) => normalizeRun(item, pid)).filter(Boolean));
        runsByProject.set(pid, normalized);
        fetchedProjects.add(pid);
        renderProjectMounts(pid);
        notifyBadges(pid);
        return normalized;
      } finally {
        pendingFetches.delete(pid);
      }
    })();
    pendingFetches.set(pid, promise);
    return promise;
  }

  function applyLiveUpdate(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const rawRun = payload.run && typeof payload.run === 'object' ? payload.run : payload;
    const projectId = String(rawRun.projectId || payload.projectId || '').trim();
    const runId = String(rawRun.runId || rawRun.id || '').trim();
    if (!projectId || !runId) return null;

    const existingList = runsByProject.get(projectId) || [];
    const existing = existingList.find((item) => item.runId === runId);
    const mergedRaw = existing ? { ...existing, ...rawRun, projectId, runId } : { ...rawRun, projectId, runId };
    const normalized = normalizeRun(mergedRaw, projectId);
    if (!normalized) return null;

    const nextList = sortRuns([
      ...existingList.filter((item) => item.runId !== runId),
      normalized,
    ]);
    runsByProject.set(projectId, nextList);
    fetchedProjects.add(projectId);
    renderProjectMounts(projectId);
    notifyBadges(projectId);
    return normalized;
  }

  function mountIntoLedgerModal(modalEl, options = {}) {
    if (!modalEl) return null;
    const projectId = String(options.projectId || '').trim();
    if (!projectId) return null;

    const host = modalEl.querySelector?.('.sm-modal-body') || modalEl;
    let section = host.querySelector(':scope > .wf-overview-section');
    if (!section) {
      section = el('section', 'wf-overview-section');
      section.setAttribute('aria-label', textFor('sectionTitle', getLang(options.lang)));
      section.hidden = true;
      const tabsEl = host.querySelector(':scope > #project-inbox-tabs');
      if (tabsEl) host.insertBefore(section, tabsEl);
      else host.prepend(section);
    }

    const ctx = {
      section,
      projectId,
      apiFetch: options.apiFetch,
      lang: options.lang,
      onBadgeChange: options.onBadgeChange,
    };
    mounts.set(section, ctx);
    renderSection(ctx);

    if (options.apiFetch && !fetchedProjects.has(projectId)) {
      void fetchRuns(projectId, options.apiFetch).catch(() => {});
    }
    return section;
  }

  function countNeedsInput(projectId) {
    const pid = String(projectId || '').trim();
    if (!pid) return 0;
    const runs = runsByProject.get(pid) || [];
    return runs.filter((run) => run.status === 'limit_reached').length;
  }

  function getRuns(projectId) {
    const pid = String(projectId || '').trim();
    return [...(runsByProject.get(pid) || [])];
  }

  window.HubWorkflowUI = {
    fetchRuns,
    applyLiveUpdate,
    mountIntoLedgerModal,
    countNeedsInput,
    getRuns,
  };
})();

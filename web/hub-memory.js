(() => {
  'use strict';

  const copy = {
    scope: ['Scope', '范围'], filter: ['Filter by scope', '按范围筛选'], category: ['Category', '类别'],
    title: ['Title', '标题'], content: ['Memory (no credentials)', '记忆内容（请勿填写凭据）'],
    kind: ['Kind', '记忆类型'], keepKind: ['Unspecified', '未指定'], rule: ['Rule', '规则'], fact: ['Volatile fact', '易变事实'],
    preference: ['Preference', '用户偏好'], decision: ['Decision', '长期决策'],
    cluster_lesson: ['Cluster lesson', '集群经验'], routing_rule: ['Routing rule', '路由规则'],
    expiry: ['Fact expiry', '事实保留时间'], keepExpiry: ['Keep current / default to 7 days', '保留原期限 / 新事实默认 7 天'],
    days: ['days', '天'], refresh: ['Refresh memory', '刷新记忆'], add: ['Add memory', '新增记忆'],
    edit: ['Edit memory', '编辑记忆'], chiefEdit: ['Edit', '编辑'], cancel: ['Cancel', '取消编辑'], save: ['Save', '保存'],
    pin: ['Pin', '置顶'], unpin: ['Unpin', '取消置顶'], archive: ['Archive', '归档'], chiefArchive: ['Archive', '归档删除'],
    inherited: ['Inherited global memory (read-only)', '继承的全局记忆（只读）'],
    inheritedHosts: ['Relevant host memory (read-only)', '相关宿主记忆（只读）'],
    readOnly: ['Read-only', '只读'], expired: ['Expired', '已到期'], superseded: ['Superseded', '已被替代'], invalid: ['Invalid metadata', '无效元数据'],
    none: ['No memories.', '暂无长期记忆。'], loading: ['Loading cloud memory…', '正在读取云端记忆…'],
    error: ['Could not read cloud memory.', '云端记忆读取失败'],
    fallback: ['Index unavailable for this scope: shorten or unpin entries, or archive old entries.', '此范围已回退为旧版参考区块：请缩短或取消置顶，或归档旧条目。'],
    dreaming: ['Weekly Dreaming proposals', '每周 Dreaming 提案'], pending: ['pending', '待审'],
    queueFull: ['Queue is full. New candidates may be skipped.', '队列已满，新建议可能被跳过。'],
    noProposals: ['No proposals to review or undo.', '暂无可审阅或撤销的提案。'],
    evidence: ['Work order evidence', '工单证据'], before: ['Before', '变更前'], after: ['After', '变更后'],
    empty: ['No entry', '无条目'], replacement: ['Replace fact', '替代事实'],
    apply: ['Apply', '应用'], ignore: ['Ignore', '忽略'], undo: ['Undo', '撤销'],
    proposalAdd: ['Add', '新增'], proposalUpdate: ['Update', '更新'], applied: ['Applied', '已应用'],
    reviewBy: ['Review by', '审阅截止'], tags: ['Tags', '标签'],
    reviewError: ['Could not load Dreaming proposals.', 'Dreaming 提案读取失败'],
    sleepPreview: ['Sleep preview', '整理预览 / 睡眠整合'],
    sleepTitle: ['Sleep consolidation preview', '睡眠整合预览'],
    sleepLoading: ['Running consolidation preview…', '正在分析可归档条目…'],
    sleepError: ['Could not run sleep consolidation preview.', '整理预览失败'],
    sleepApplyError: ['Could not apply sleep archival.', '归档执行失败'],
    sleepConfirm: ['Confirm archive', '确认归档'],
    sleepClose: ['Close', '关闭'],
    sleepExamined: ['Examined', '已扫描'],
    sleepExact: ['Exact duplicates', '完全重复'],
    sleepExpired: ['Expired', '已到期'],
    sleepNear: ['Near duplicates', '近似重复'],
    sleepBorderline: ['Borderline clusters', '边界合并簇'],
    sleepTidy: ['Memories look tidy; nothing to archive.', '当前记忆整洁，无需归档。'],
    sleepArchiveList: ['Proposed archival', '待归档条目'],
    sleepSynthesisList: ['Borderline synthesis (preview only)', '边界合并建议（仅预览）'],
    sleepArchivedDone: ['Archived', '已归档'],
    sleepSkipped: ['skipped', '已跳过'],
    reason_exact_duplicate: ['Exact duplicate', '完全重复'],
    reason_expired_ttl: ['Expired', '已到期'],
    reason_near_duplicate: ['Near duplicate', '近似重复'],
  };
  const label = (key) => copy[key]?.[window.SidebarI18n?.getLanguage() === 'en' ? 0 : 1] || key;

  const D = window.HubDom;
  const { node } = D;

  function mount(panel, { api, project, prefix = 'sm-memory', canReview = () => false }) {
    let editing = null;
    let version = 0;
    const projectQuery = project ? `?projectId=${encodeURIComponent(project.projectId)}` : '';
    const endpoint = (id = '', params = projectQuery) => `/api/memory${id ? `/${encodeURIComponent(id)}` : ''}${params}`;
    const form = node('form', '', 'sm-memory-form');
    const list = node('div', '', 'sm-memory-list');
    const status = node('p', '', 'mcp-settings-hint');
    const error = node('p', '', 'error-text hidden');
    const filterForm = node('form', '', 'sm-memory-form');
    const filter = project ? null : field(filterForm, 'input', 'filter');
    if (filter) {
      filter.placeholder = 'global / host:host-id / repo:owner/name';
      filter.maxLength = 1029;
      filterForm.addEventListener('submit', (event) => { event.preventDefault(); void load(); });
    }
    const refresh = button('refresh', filter ? null : load);
    const sleepBtn = button('sleepPreview', () => void runSleepPreview());
    sleepBtn.id = `${prefix}-sleep-preview`;
    const sleepCard = node('section', '', 'sm-memory-item hidden');
    sleepCard.id = `${prefix}-sleep-card`;
    sleepCard.setAttribute('aria-live', 'polite');
    const toolbar = node('div', '', 'sm-memory-actions');
    if (filter) {
      refresh.type = 'submit';
      toolbar.append(refresh, sleepBtn);
      filterForm.append(toolbar);
    } else {
      toolbar.append(refresh, sleepBtn);
    }
    const inherited = section('inherited');
    const inheritedHosts = section('inheritedHosts');
    const reviewQueue = section('dreaming');
    const reviewStatus = node('p', '', 'mcp-settings-hint');
    const reviewError = node('p', '', 'error-text hidden');
    reviewQueue.container.id = `${prefix}-proposals`;
    reviewStatus.setAttribute('aria-live', 'polite');
    reviewError.setAttribute('role', 'alert');
    reviewQueue.rows.before(reviewStatus, reviewError);
    const scope = field(form, project ? 'select' : 'input', 'scope');
    if (project) {
      for (const repo of [project.primaryRepo, ...project.additionalRepos]) scope.add(new Option(repo, `repo:${repo}`));
    } else {
      scope.defaultValue = 'global';
      scope.maxLength = 1029;
      scope.placeholder = 'global / host:host-id';
    }
    scope.required = true;
    const category = field(form, 'select', 'category');
    for (const key of ['preference', 'decision', 'cluster_lesson', 'routing_rule']) category.add(new Option(label(key), key));
    const kind = field(form, 'select', 'kind');
    kind.add(new Option(label('keepKind'), ''));
    for (const key of ['preference', 'decision', 'rule', 'fact']) kind.add(new Option(label(key), key));
    const expiry = field(form, 'select', 'expiry');
    expiry.add(new Option(label('keepExpiry'), ''));
    for (const days of [1, 7, 14]) expiry.add(new Option(`${days} ${label('days')}`, String(days)));
    const title = field(form, 'input', 'title');
    title.required = true; title.maxLength = 80;
    const content = field(form, 'textarea', 'content');
    content.required = true; content.maxLength = 400; content.rows = 3;
    const pinned = node('input');
    pinned.id = `${prefix}-pinned`;
    pinned.type = 'checkbox';
    const pinLabel = node('label');
    pinLabel.append(pinned, node('span', label('pin')));
    const save = button('add', null, 'btn-secondary');
    save.type = 'submit';
    const cancel = button('cancel', reset);
    const actions = node('div', '', 'sm-memory-actions');
    actions.append(pinLabel, save, cancel);
    form.append(actions);
    form.id = `${prefix}-form`;
    for (const [name, element] of Object.entries({ status, error, list, refresh, add: save, cancel })) element.id = `${prefix}-${name}`;
    status.setAttribute('aria-live', 'polite');
    error.setAttribute('role', 'alert');
    panel.append(filter ? filterForm : toolbar, status, error, sleepCard, list, inherited.container, inheritedHosts.container, form, reviewQueue.container);
    kind.addEventListener('change', updateExpiry);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (save.disabled) return;
      const body = { scope: scope.value, category: category.value, title: title.value, content: content.value,
        pinned: pinned.checked, ...(kind.value ? { memoryKind: kind.value } : {}) };
      if (kind.value === 'fact' && expiry.value) body.ttlDays = Number(expiry.value);
      if (['preference', 'rule'].includes(kind.value) && editing?.expiresAt) body.expiresAt = null;
      if (await write(save, editing?.id, editing ? 'PATCH' : 'POST', body)) reset();
    });
    reset();
    return { load };

    function field(parent, tag, key) {
      return D.field(parent, label(key), { tag, id: `${prefix}-${key}`, name: key, wrap: false });
    }

    function button(key, handler, className = 'btn-ghost-sm') {
      return D.button(label(key), handler, { className });
    }

    function section(key) {
      const container = node('details');
      const rows = node('div', '', 'sm-memory-list');
      container.append(node('summary', label(key)), rows);
      container.hidden = true;
      return { container, rows };
    }

    function updateExpiry() {
      if (editing?.memoryKind && !kind.value) kind.value = editing.memoryKind;
      for (const element of [expiry, expiry.previousElementSibling]) element.hidden = kind.value !== 'fact';
    }

    function reset() {
      editing = null;
      form.reset();
      scope.disabled = false;
      save.textContent = label('add');
      cancel.hidden = true;
      updateExpiry();
    }

    function card(item, readOnly = item.readOnly) {
      const row = node('article', '', 'sm-memory-item');
      const badge = item.memoryStatus && item.memoryStatus !== 'active' ? label(item.memoryStatus) : '';
      const meta = [item.scope, item.category && label(item.category), item.memoryKind && label(item.memoryKind),
        badge, readOnly && label('readOnly'), item.expiresAt && new Date(item.expiresAt).toLocaleString()].filter(Boolean);
      const preview = [...item.content];
      row.append(node('strong', `${item.pinned ? '★ ' : ''}${item.title}`),
        node('span', meta.join(' · '), 'sm-memory-category'),
        node('p', preview.length > 120 ? `${preview.slice(0, 119).join('')}…` : item.content));
      if (readOnly) return row;
      const controls = node('div', '', 'sm-memory-actions');
      const edit = button(project ? 'edit' : 'chiefEdit', () => {
        editing = item;
        scope.value = item.scope;
        scope.disabled = Boolean(project);
        category.value = item.category;
        kind.value = item.memoryKind || '';
        expiry.value = '';
        title.value = item.title;
        content.value = item.content;
        pinned.checked = Boolean(item.pinned);
        save.textContent = label('save');
        cancel.hidden = false;
        updateExpiry();
        title.focus();
      });
      const pin = button(item.pinned ? 'unpin' : 'pin', () => void write(pin, item.id, 'PATCH', { pinned: !item.pinned }));
      const archive = button(project ? 'archive' : 'chiefArchive', async () => {
        if (await write(archive, item.id, 'DELETE') && editing?.id === item.id) reset();
      });
      controls.append(edit, pin, archive);
      row.append(controls);
      return row;
    }

    function showError(message) {
      error.textContent = message;
      error.classList.remove('hidden');
    }

    function sleepPayload() {
      const payload = {};
      if (project) payload.projectId = project.projectId;
      const filtered = filter?.value.trim();
      if (filtered) payload.scope = filtered;
      return payload;
    }

    function clearSleepPreview() {
      sleepCard.classList.add('hidden');
      sleepCard.replaceChildren();
    }

    function renderSleepPreview(data, previewPayload, previewVersion) {
      const summary = data?.summary || {};
      const archiveItems = Array.isArray(data?.archiveProposed) ? data.archiveProposed : [];
      const synthesisItems = Array.isArray(data?.synthesisProposed) ? data.synthesisProposed : [];
      sleepCard.replaceChildren();
      sleepCard.classList.remove('hidden');
      sleepCard.append(
        node('strong', label('sleepTitle')),
        node(
          'div',
          `${label('sleepExamined')}: ${data?.examined ?? 0} · ${label('sleepExact')}: ${summary.exactDuplicates ?? 0} · ${label('sleepExpired')}: ${summary.expired ?? 0} · ${label('sleepNear')}: ${summary.nearDuplicates ?? 0} · ${label('sleepBorderline')}: ${summary.borderlineClusters ?? 0}`,
          'sm-memory-diff',
        ),
      );
      if (archiveItems.length > 0) {
        const archiveBlock = node('div', '', 'sm-memory-diff');
        archiveBlock.append(node('strong', `${label('sleepArchiveList')} (${archiveItems.length})`));
        for (const item of archiveItems.slice(0, 8)) {
          const reasonText = label(`reason_${item.reason}`) || item.reason;
          const simText = typeof item.similarity === 'number' ? ` · ${Math.round(item.similarity * 100)}%` : '';
          archiveBlock.append(node('div', `${item.title || item.id} (${reasonText}${simText})`, 'mcp-settings-hint'));
        }
        sleepCard.append(archiveBlock);
      }
      if (synthesisItems.length > 0) {
        const synthBlock = node('div', '', 'sm-memory-diff');
        synthBlock.append(node('strong', `${label('sleepSynthesisList')} (${synthesisItems.length})`));
        for (const cluster of synthesisItems.slice(0, 5)) {
          const pct = typeof cluster.maxSimilarity === 'number' ? ` · ${Math.round(cluster.maxSimilarity * 100)}%` : '';
          synthBlock.append(
            node('div', `${(cluster.titles || []).join(' / ')}${pct}`, 'mcp-settings-hint'),
            node('div', cluster.suggestedContent || '', 'sm-memory-diff'),
          );
        }
        sleepCard.append(synthBlock);
      }
      if (archiveItems.length === 0 && synthesisItems.length === 0) {
        sleepCard.append(node('p', label('sleepTidy'), 'mcp-settings-hint'));
      }
      const controls = node('div', '', 'sm-memory-actions');
      const applyError = node('p', '', 'error-text hidden');
      applyError.setAttribute('role', 'alert');
      if (archiveItems.length > 0) {
        const confirmBtn = D.button(`${label('sleepConfirm')} (${archiveItems.length})`, async () => {
          if (version !== previewVersion) {
            clearSleepPreview();
            return;
          }
          confirmBtn.disabled = true;
          sleepBtn.disabled = true;
          applyError.classList.add('hidden');
          try {
            const result = await api('/api/memory/sleep/apply', {
              method: 'POST',
              body: JSON.stringify({
                ...previewPayload,
                confirm: true,
                archiveIds: archiveItems.map((entry) => entry.id),
              }),
            });
            const skipped = Array.isArray(result?.skippedIds) ? result.skippedIds.length : 0;
            const summaryLine = `${label('sleepArchivedDone')}: ${result?.archivedCount ?? 0}`
              + (skipped > 0 ? ` · ${label('sleepSkipped')}: ${skipped}` : '');
            const afterLoadVersion = version + 1;
            await load();
            if (version !== afterLoadVersion || !panel.isConnected) return;
            const doneControls = node('div', '', 'sm-memory-actions');
            doneControls.append(button('sleepClose', clearSleepPreview));
            sleepCard.replaceChildren(
              node('strong', label('sleepTitle')),
              node('p', summaryLine, 'mcp-settings-hint'),
              doneControls,
            );
            sleepCard.classList.remove('hidden');
          } catch (failure) {
            applyError.textContent = failure.message || label('sleepApplyError');
            applyError.classList.remove('hidden');
            confirmBtn.disabled = false;
          } finally {
            sleepBtn.disabled = false;
          }
        }, { className: 'btn-secondary' });
        confirmBtn.id = `${prefix}-sleep-apply`;
        controls.append(confirmBtn);
      }
      controls.append(button('sleepClose', clearSleepPreview));
      sleepCard.append(controls, applyError);
    }

    async function runSleepPreview() {
      if (sleepBtn.disabled) return;
      const request = version;
      const previewPayload = sleepPayload();
      sleepBtn.disabled = true;
      error.classList.add('hidden');
      sleepCard.replaceChildren(node('p', label('sleepLoading'), 'mcp-settings-hint'));
      sleepCard.classList.remove('hidden');
      try {
        const data = await api('/api/memory/sleep/preview', {
          method: 'POST',
          body: JSON.stringify(previewPayload),
        });
        if (version !== request || !panel.isConnected) return;
        renderSleepPreview(data, previewPayload, request);
      } catch (failure) {
        if (version !== request) return;
        clearSleepPreview();
        showError(failure.message || label('sleepError'));
      } finally {
        sleepBtn.disabled = false;
      }
    }

    function proposalCard(proposal) {
      const { id, revision, mode, evidenceRef, reason, before, after, scope, reviewBy } = proposal;
      const row = node('article', '', 'sm-memory-item');
      const operation = { add: 'proposalAdd', update: 'proposalUpdate', archive: 'archive', replace: 'replacement' }[mode];
      row.append(node('strong', `${label(operation)} · ${scope}`));
      row.append(node('div', `${label('evidence')}: ${evidenceRef.roomId} / ${evidenceRef.workOrderId}`, 'sm-memory-diff'));
      row.append(node('div', reason, 'sm-memory-diff'));
      for (const [name, item] of [['before', before], ['after', after]]) {
        const block = node('div', '', 'sm-memory-diff');
        block.append(node('strong', label(name)));
        if (item) {
          const details = [item.category && label(item.category), item.memoryKind && label(item.memoryKind),
            item.expiresAt && new Date(item.expiresAt).toLocaleString(),
            item.tags?.length && `${label('tags')}: ${item.tags.join(', ')}`,
            item.active === false && label('archive')].filter(Boolean);
          block.append(node('div', item.title), node('div', item.content), node('div', details.join(' · '), 'mcp-settings-hint'));
        } else block.append(node('div', label('empty')));
        row.append(block);
      }
      const applied = proposal.status === 'applied';
      row.append(node('div', applied ? label('applied') : `${label('reviewBy')}: ${new Date(reviewBy).toLocaleString()}`, 'mcp-settings-hint'));
      const controls = node('div', '', 'sm-memory-actions');
      const actionError = node('div', '', 'error-text hidden');
      actionError.setAttribute('role', 'alert');
      const actions = (applied ? ['undo'] : ['apply', 'ignore']).map((action) => button(action, async () => {
        if (!canReview()) return;
        for (const control of actions) control.disabled = true;
        actionError.classList.add('hidden');
        try {
          await api(`/api/memory/proposals/${encodeURIComponent(id)}/${action}`, {
            method: 'POST', body: JSON.stringify({ revision }),
          });
          await load();
        } catch (failure) {
          actionError.textContent = failure.message || label('reviewError');
          actionError.classList.remove('hidden');
        } finally {
          for (const control of actions) control.disabled = false;
        }
      }));
      controls.append(...actions);
      row.append(controls, actionError);
      return row;
    }

    async function loadProposals(request) {
      const allowed = canReview();
      reviewQueue.container.hidden = !allowed;
      reviewQueue.rows.replaceChildren();
      reviewError.classList.add('hidden');
      if (!allowed) return;
      reviewStatus.textContent = label('loading');
      try {
        const data = await api('/api/memory/proposals');
        if (version !== request || !panel.isConnected || !canReview()) return;
        reviewStatus.textContent = `${data.pendingCount}/${data.maxPending} ${label('pending')}`
          + (data.pendingCount >= data.maxPending ? ` · ${label('queueFull')}` : '');
        reviewQueue.rows.replaceChildren(...(data.proposals.length ? data.proposals.map(proposalCard) : [node('p', label('noProposals'))]));
      } catch (failure) {
        if (version !== request || !canReview()) return;
        reviewStatus.textContent = '';
        reviewError.textContent = failure.message || label('reviewError');
        reviewError.classList.remove('hidden');
      }
    }

    async function load() {
      const request = ++version;
      clearSleepPreview();
      void loadProposals(request);
      const params = new URLSearchParams(projectQuery);
      const filtered = filter?.value.trim();
      if (filtered) params.set('scope', filtered);
      params.set('includeArchived', '1');
      error.classList.add('hidden');
      status.textContent = label('loading');
      try {
        const data = await api(endpoint('', `?${params}`));
        if (version !== request || !panel.isConnected) return;
        const items = data.items.filter((item) => item.active !== false);
        const readOnlyFilter = filtered?.startsWith('repo:');
        form.hidden = Boolean(readOnlyFilter);
        form.classList.toggle('hidden', Boolean(readOnlyFilter));
        sleepBtn.hidden = Boolean(readOnlyFilter);
        if (readOnlyFilter) clearSleepPreview();
        status.textContent = `${data.activeCount}/${data.maxItems}${data.projectionFallback ? ` · ${label('fallback')}` : ''}`;
        list.replaceChildren(...(items.length ? items.map((item) => card(item)) : [node('p', label('none'))]));
        const globalItems = (data.inherited || []).filter((item) => item.scope === 'global');
        const hostItems = (data.inherited || []).filter((item) => item.scope !== 'global');
        for (const [group, entries] of [[inherited, globalItems], [inheritedHosts, hostItems]]) {
          group.container.hidden = entries.length === 0;
          group.rows.replaceChildren(...entries.map((item) => card(item, true)));
        }
      } catch (failure) {
        if (version !== request) return;
        list.replaceChildren();
        status.textContent = label('error');
        showError(failure.message || label('error'));
      }
    }

    async function write(control, id, method, body) {
      control.disabled = true;
      error.classList.add('hidden');
      try {
        await api(endpoint(id), { method, ...(body ? { body: JSON.stringify(body) } : {}) });
        await load();
        return true;
      } catch (failure) {
        showError(failure.message || label('error'));
        return false;
      } finally {
        control.disabled = false;
      }
    }
  }

  window.HubMemory = { mount };
})();

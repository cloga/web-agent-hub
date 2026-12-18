(() => {
  'use strict';

  const copy = {
    close: ['Close', '关闭'], refresh: ['Refresh', '刷新'],
    loading: ['Loading…', '正在加载…'],
    invalidList: ['Could not read the project list.', '无法读取项目列表。'],
    name: ['Name', '名称'], slug: ['Slug', '短标识'], primaryRepo: ['Primary repository', '主仓库'],
    additionalRepos: ['Additional repositories (one per line)', '附加仓库（每行一个）'],
    repoPlaceholder: ['e.g. https://github.com/owner/name', '例如 https://github.com/owner/name'],
    repoHelp: ['Use owner/name or a full GitHub or Azure DevOps Git URL.', '支持 owner/name 或完整的 GitHub、Azure DevOps Git 地址。'],
    slugHelp: ['1–64 lowercase letters, digits or hyphens.', '1–64 个小写字母、数字或连字符。'],
    description: ['Description', '描述'], instructions: ['Project instructions (do not enter credentials)', '项目规则（请勿输入凭据）'],
    basics: ['Basic information', '基础信息'], routing: ['Repository & host', '仓库与宿主机'],
    guidance: ['Description & instructions', '描述与项目规则'],
    leadLocalEditPolicy: ['Allow Project Lead to edit and run commands locally', '允许 Project Lead 本机直接编辑/运行命令'],
    leadLocalEditHelp: ['Off: local writes and commands are blocked; dispatch coding and tests to isolated worktrees. On: this Project Lead can edit and run commands locally within the selected execution mode.',
      '关闭：硬拦截本机编辑与命令，改代码、跑测试须派发到独立 worktree。开启：该项目的 Lead 可按所选执行模式在本机编辑和运行命令。'],
    leadLocalEditOff: ['Off · orchestration only', '关闭 · 仅编排'],
    leadLocalEditOn: ['On · allow local execution', '开启 · 允许本机执行'],
    leadLocalEditOnce: ['Allow local execution this turn', '本轮允许本机执行'],
    leadLocalEditOnceHint: ['Applies to the next message only', '仅对下一条消息生效'],
    cancelLeadLocalEditOnce: ['Cancel local execution for this turn', '取消本轮本机执行'],
    defaultHostId: ['Preferred host', '首选宿主机'], autoHost: ['Automatic (no preference)', '自动选择（不指定）'],
    hostHelp: ['Automatic uses an eligible online host for the primary repository.', '自动选择会使用符合主仓库要求的在线宿主机。'],
    savedHostUnavailable: ['Not in the current host list', '不在当前宿主机列表中'],
    archived: ['Archived', '已归档'], save: ['Save', '保存'], remove: ['Delete project', '删除项目'],
    confirmDelete: ['Delete this project? Its chat history will be kept.', '删除此项目？历史对话会保留。'],
    inbox: ['Project Decision Inbox', '项目决策收件箱'], memory: ['Project Memory', '项目记忆'],
    settings: ['Project Settings & Hosts', '项目设置与宿主机'],
    noHost: ['No healthy online host has the primary repository. Check matching hosts and the preferred host.',
      '没有健康在线的宿主机匹配主仓库。请检查匹配的宿主机和首选宿主机。'],
    unarchive: ['Unarchive this project in Settings to open its chat.', '请在项目设置中取消归档，再打开会话。'],
    online: ['Online', '在线'], offline: ['Offline', '离线'],
    healthy: ['Execution ready', '可执行'], unhealthy: ['Execution unavailable', '暂不可执行'],
    unknownExecution: ['Execution unknown', '执行状态未知'],
    matchingHosts: ['Matching hosts', '匹配的宿主机'], otherHosts: ['Other hosts', '其他宿主机'], useHost: ['Set as preferred', '设为首选'],
    switchHost: ['Switch chat host', '切换当前会话宿主'], compact: ['Compact context', '压缩上下文'],
    rollover: ['Start a new phase', '开启新阶段'], chooseHost: ['Select a matching host first.', '请先选择匹配的宿主机。'],
    enterRepo: ['Enter a valid primary repository to find matching hosts.', '输入有效的主仓库地址以查找匹配的宿主机。'],
    noMatch: ['No host reports a workspace for this repository. Other hosts are listed in the picker.',
      '没有宿主机上报此仓库的工作区。下拉框仍会列出其他宿主机。'],
    noListedHosts: ['No online or registered hosts are listed.', '没有在线或已注册的宿主机。'],
    hostListError: ['Could not refresh the host list.', '无法刷新宿主机列表。'],
    hostMatchError: ['Could not refresh project host matches.', '无法刷新项目匹配的宿主机。'],
    pushOk: ['Push healthy', '推送正常'], pushWarning: ['Push warning', '推送警告'],
    pushBlocked: ['Push blocked', '推送受阻'], pushUnknown: ['Push unknown', '推送状态未知'],
    prReady: ['PR ready', '可创建 PR'], noPr: ['PR unavailable', '无法创建 PR'], unknownPr: ['PR unknown', 'PR 状态未知'],
    ram: ['RAM', '内存'],
  };
  const label = (key) => copy[key][window.SidebarI18n.getLanguage() === 'en' ? 0 : 1];
  const endpoint = (id) => `/api/projects${id ? `/${encodeURIComponent(id)}` : ''}`;
  const foldStorageKey = 'hub_projects_fold_v1';
  const controls = Object.fromEntries(['inbox', 'memory', 'settings'].map((key) => [key, document.getElementById(`project-${key}-btn`)]));
  const badge = document.getElementById('project-inbox-badge');
  const localEditOverride = createLocalEditOverride(
    document.getElementById('project-local-edit-once'), document.getElementById('project-local-edit-pill'),
  );
  let view;

  function createLocalEditOverride(item, chip) {
    const title = item.querySelector('strong');
    const hint = item.querySelector('small');
    const chipText = chip.querySelector('span');
    let sessionId;
    let enabled = false;
    function setEnabled(value) {
      enabled = value;
      item.setAttribute('aria-checked', String(enabled));
      chip.hidden = !enabled;
    }
    item.addEventListener('click', () => { if (sessionId) setEnabled(!enabled); });
    chip.addEventListener('click', () => setEnabled(false));
    return {
      render(session, project) {
        const nextId = project && session?.sessionRole === 'project_coordinator' && !session.isSuperMaster
          && !session.rolloverTargetId && session.scopeKind !== 'fleet_ops' && session.memberId === project.ownerMemberId
          && project.leadLocalEditPolicy !== 'allow_local_edit' ? session.sessionId : '';
        if (nextId !== sessionId || !nextId) setEnabled(false);
        sessionId = nextId;
        item.hidden = !sessionId;
        title.textContent = chipText.textContent = label('leadLocalEditOnce');
        hint.textContent = label('leadLocalEditOnceHint');
        chip.setAttribute('aria-label', label('cancelLeadLocalEditOnce'));
      },
      take(targetSessionId) {
        if (!sessionId || targetSessionId !== sessionId || !enabled) return false;
        setEnabled(false);
        return true;
      },
    };
  }

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function button(key, action, variant) {
    const control = node('button', label(key), 'project-button');
    if (variant) control.classList.add(`project-button-${variant}`);
    control.type = 'button';
    if (action) control.addEventListener('click', action);
    return control;
  }

  function status() {
    const line = node('p', '', 'project-status');
    line.setAttribute('role', 'status');
    return line;
  }

  function reset() {
    view?.dialog.close();
    view?.dialog.remove();
    view = undefined;
    localEditOverride.render(null, null);
    for (const control of Object.values(controls)) control?.classList.add('hidden');
  }

  function loadCollapsed() {
    try { return localStorage.getItem(foldStorageKey) !== 'false'; }
    catch { return true; }
  }

  function setCollapsed(value) {
    if (!view || view.collapsed === value) return;
    view.collapsed = value;
    try { localStorage.setItem(foldStorageKey, String(value)); }
    catch { /* The disclosure still works with storage disabled. */ }
  }

  function displayRepo(repo) {
    return repo.replace(/^(?:https:\/\/)?dev\.azure\.com\//i, '').split('/').map((part) => {
      try { return decodeURIComponent(part); }
      catch { return part.replace(/%20/gi, ' '); }
    }).join('/');
  }

  function renderList(current) {
    const count = current.disclosure?.querySelector('.sidebar-section-count');
    if (count) count.textContent = current.loaded && !current.error ? String(current.projects.length) : '';
    current.list.replaceChildren();
    if (current.loading) {
      current.list.append(node('p', label('loading'), 'tree-empty'));
    } else if (!current.projects.length && !current.error && current.loaded) {
      current.list.append(node('p', window.SidebarI18n.t('emptyProjects'), 'tree-empty'));
    }
    if (current.error) {
      current.list.append(node('p', current.error, 'project-status'), button('refresh', () => void load(current)));
    }
    for (const project of current.projects) {
      const row = node('div', '', 'project-list-row');
      const item = node('button', '', 'project-list-item');
      item.type = 'button';
      const name = node('span', project.name, 'project-row-name');
      name.title = project.name;
      const repo = node('small', `${displayRepo(project.primaryRepo)}${project.archived ? ` · ${label('archived')}` : ''}`, 'project-row-repo');
      repo.title = project.primaryRepo;
      item.append(name, repo);
      if (current.active?.projectId === project.projectId) item.setAttribute('aria-current', 'true');
      item.disabled = current.launch?.projectId === project.projectId;
      item.addEventListener('click', () => void launchProject(current, project));
      const settings = node('button', '', 'project-row-settings');
      settings.type = 'button';
      settings.addEventListener('click', () => openEditor(current, project));
      settings.replaceChildren(controls.settings?.querySelector('svg')?.cloneNode(true) || node('span', '…'));
      settings.setAttribute('aria-label', `${label('settings')} · ${project.name}`);
      settings.title = settings.getAttribute('aria-label');
      row.append(item, settings);
      if (current.launchError?.projectId === project.projectId) {
        row.append(node('p', current.launchError.message, 'project-status project-row-error'));
      }
      current.list.append(row);
    }
  }

  async function load(current) {
    const projectsAtStart = current.projects;
    current.loading = true;
    current.error = '';
    renderList(current);
    try {
      const { projects } = await current.api(endpoint());
      if (view !== current) return;
      if (current.projects !== projectsAtStart) return load(current);
      if (!Array.isArray(projects)) throw new Error(label('invalidList'));
      current.projects = projects;
      updateCockpit(current);
    } catch (error) {
      current.error = error.message;
    }
    current.loading = false;
    current.loaded = true;
    if (view === current) renderList(current);
  }

  function section({ member, activeSession, createSidebarSection, createSidebarAddButton, icon, ...actions }) {
    if (member?.role !== 'owner') { reset(); return null; }
    if (view?.memberId !== member.memberId) {
      reset();
      const dialog = node('dialog', '', 'project-dialog');
      dialog.setAttribute('aria-labelledby', 'project-dialog-title');
      dialog.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !dialog.matches(':modal')) {
          event.stopPropagation();
          dialog.close();
        }
      });
      const current = { memberId: member.memberId, ...actions, dialog, projects: [], collapsed: loadCollapsed() };
      view = current;
      current.list = node('div', '', 'project-list');
      current.list.id = 'sidebar-project-list';
      document.body.append(dialog);
    }
    const current = view;
    if (activeSession?.sessionRole === 'project_coordinator' && activeSession.sessionId !== current.activeSession?.sessionId) {
      setCollapsed(false);
    }
    current.activeSession = activeSession;
    const { section, header, disclosure } = createSidebarSection({
      key: 'projects', className: 'project-section', icon: icon(), collapsed: current.collapsed,
      count: current.loaded && !current.error ? current.projects.length : '', setCollapsed,
    });
    current.disclosure = disclosure;
    disclosure.setAttribute('aria-controls', current.list.id);
    header.appendChild(createSidebarAddButton(window.SidebarI18n.t('newProject'), () => openEditor(current)));
    current.list.hidden = current.collapsed;
    section.appendChild(current.list);
    const changed = updateCockpit(current);
    const language = window.SidebarI18n.getLanguage();
    if (!current.loaded && !current.loading) void load(current);
    else if (changed || current.language !== language) renderList(current);
    current.language = language;
    return section;
  }

  function show(current, title, kind = 'settings') {
    const heading = node('h2', title);
    heading.id = 'project-dialog-title';
    const top = node('header', '', 'project-actions project-dialog-header');
    const editing = kind === 'create' || kind === 'settings';
    if (editing) heading.tabIndex = -1;
    top.append(heading, button('close', () => current.dialog.close(), editing ? 'secondary' : undefined));
    const body = node('div', '', 'project-panel');
    const { dialog } = current;
    const modal = kind !== 'settings';
    if (dialog.open && dialog.matches(':modal') !== modal) dialog.close();
    dialog.dataset.panel = kind;
    dialog.replaceChildren(top, body);
    if (!dialog.open) {
      if (modal) dialog.showModal();
      else dialog.show();
    }
    return body;
  }

  function rememberProject(current, project) {
    current.projects = current.projects.some((item) => item.projectId === project.projectId)
      ? current.projects.map((item) => item.projectId === project.projectId ? project : item)
      : [...current.projects, project];
    updateCockpit(current);
    renderList(current);
  }

  async function launchProject(current, project) {
    const launch = { projectId: project.projectId };
    const startingSessionId = current.getActiveSessionId();
    const stillCurrent = () => current === view && current.launch === launch
      && current.getActiveSessionId() === startingSessionId;
    current.launch = launch;
    current.launchError = null;
    renderList(current);
    try {
      if (project.archived) {
        current.launchError = { projectId: project.projectId, message: label('unarchive') };
        openEditor(current, project);
        return;
      }
      let sessionId = project.coordinatorSessionId;
      const known = current.getSessions().some((session) => session.sessionId === sessionId
        && session.projectId === project.projectId && session.sessionRole === 'project_coordinator'
        && !session.archivedAt && !session.hidden);
      if (!known) {
        const data = await current.api(`${endpoint(project.projectId)}/coordinator`, { method: 'POST', body: '{}' });
        if (!stillCurrent()) return;
        sessionId = data.sessionId;
        rememberProject(current, data.project);
        await current.loadSessions('', { skipAutoSelect: true });
        if (!stillCurrent()) return;
      }
      if (!sessionId) throw new Error('Coordinator session missing from response.');
      const selecting = current.selectSession(sessionId, { expandTree: false });
      current.toggleSidebar(false);
      await selecting;
    } catch (error) {
      if (current === view && current.launch === launch) {
        current.launchError = { projectId: project.projectId, message: error.code === 'PROJECT_NO_HOST' ? label('noHost') : error.message };
      }
    } finally {
      if (current === view && current.launch === launch) {
        current.launch = null;
        renderList(current);
      }
    }
  }

  function updateCockpit(current) {
    const session = current.activeSession;
    const project = session?.sessionRole === 'project_coordinator' && !session.archivedAt && !session.hidden
      ? current.projects.find((item) => item.projectId === session.projectId && !item.archived
        && item.coordinatorSessionId === session.sessionId)
      : null;
    const changed = current.active?.projectId !== project?.projectId;
    if (changed && current.active && current.dialog.open) current.dialog.close();
    current.active = project;
    localEditOverride.render(session, project);
    if (changed) current.ledger = project ? { projectId: project.projectId, orders: [] } : null;
    for (const [key, control] of Object.entries(controls)) {
      if (!control) continue;
      control.classList.toggle('hidden', !project);
      control.setAttribute('aria-label', label(key));
      control.title = label(key);
    }
    if (changed) {
      updateBadge(current);
      void refreshLedger(current);
    }
    return changed;
  }

  function updateBadge(current) {
    if (!badge) return;
    const count = window.DecisionInboxCounts(current.ledger?.orders || []).needsDecision;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
  }

  function refreshLedger(current = view) {
    const ledger = current?.ledger;
    if (!ledger || ledger.pending) return ledger?.pending;
    ledger.pending = (async () => {
      try {
        const { orders } = await current.readLedger(ledger.projectId);
        ledger.orders = orders;
        ledger.error = '';
      } catch (error) {
        ledger.error = error.message;
      } finally {
        ledger.pending = null;
        if (current === view && current.ledger === ledger) {
          updateBadge(current);
          ledger.render?.();
        }
      }
    })();
    return ledger.pending;
  }

  function openLedger(current, project) {
    const ledger = current.ledger;
    const panel = show(current, `${label('inbox')} · ${project.name}`, 'inbox');
    const line = status();
    const tabs = node('div', '', 'sm-ledger-filters');
    tabs.id = 'project-inbox-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', label('inbox'));
    const list = node('div', '', 'sm-ledger-list');
    list.id = 'project-inbox-list';
    list.setAttribute('role', 'list');
    const refresh = async () => {
      if (ledger.pending) await ledger.pending;
      if (current.ledger === ledger) await refreshLedger(current);
    };
    panel.append(button('refresh', () => { line.textContent = label('loading'); void refresh(); }), line, tabs, list);
    const inbox = new window.DecisionInbox({
      ...current.inboxOptions(project, () => current.dialog.close(), refresh),
      tabs, list, api: current.api, allowBulk: false, tabIdPrefix: 'project-inbox', getMemberId: () => current.memberId, refresh,
      onUpdate: (updated) => {
        ledger.orders = ledger.orders.map((order) => order.roomId === updated.roomId
          && order.workOrderId === updated.workOrderId ? { ...order, ...updated } : order);
        if (current.ledger === ledger) {
          updateBadge(current);
          ledger.render();
        }
      },
    });
    ledger.render = () => {
      if (!panel.isConnected || !current.dialog.open) return;
      line.textContent = ledger.pending && !ledger.orders.length ? label('loading') : ledger.error || '';
      inbox.render(ledger.orders);
    };
    void refreshLedger(current);
    ledger.render();
  }

  function slugify(value) {
    return value.normalize('NFKD').replace(/\p{M}/gu, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 64).replace(/-$/, '');
  }

  function openEditor(current, project) {
    const panel = show(current, project ? `${label('settings')} · ${project.name}` : window.SidebarI18n.t('newProject'),
      project ? 'settings' : 'create');
    const form = node('form', '', 'project-editor');
    const content = node('div', '', 'project-editor-content');
    const fields = {};
    function fieldRow(key, tag, { max, required = false, hint } = {}) {
      const field = node(tag);
      field.name = key;
      field.id = `project-field-${key}`;
      if (max) field.maxLength = max;
      field.required = required;
      if (tag === 'textarea') field.rows = key === 'instructions' ? 4 : 2;
      if (key === 'slug') {
        field.pattern = '[a-z0-9\\-]{1,64}';
        field.placeholder = 'my-project';
      }
      if (key === 'primaryRepo' || key === 'additionalRepos') field.placeholder = label('repoPlaceholder');
      if (key === 'primaryRepo') field.readOnly = Boolean(project?.coordinatorSessionId);
      if (tag !== 'select') {
        field.value = key === 'additionalRepos' ? (project?.additionalRepos || []).join('\n') : project?.[key] || '';
      }
      fields[key] = field;
      const row = node('div', '', 'project-field');
      const caption = node('label', label(key));
      caption.htmlFor = field.id;
      row.append(caption, field);
      if (hint) {
        const help = node('small', label(hint));
        help.id = `project-${key}-help`;
        field.setAttribute('aria-describedby', help.id);
        row.append(help);
      }
      if (key === 'additionalRepos') field.setAttribute('aria-describedby', 'project-primaryRepo-help');
      return row;
    }

    function group(key, ...rows) {
      const section = node('fieldset', '', `project-form-group project-form-${key}`);
      const grid = node('div', '', 'project-fields');
      grid.append(...rows);
      section.append(node('legend', label(key)), grid);
      return section;
    }

    const basics = group('basics', fieldRow('name', 'input', { max: 80, required: true }),
      fieldRow('slug', 'input', { max: 64, required: true, hint: 'slugHelp' }));
    const routing = group('routing', fieldRow('primaryRepo', 'input', { max: 1024, required: true, hint: 'repoHelp' }),
      fieldRow('defaultHostId', 'select', { hint: 'hostHelp' }), fieldRow('additionalRepos', 'textarea', { max: 5124 }));
    const guidance = group('guidance', fieldRow('description', 'textarea', { max: 400 }),
      fieldRow('instructions', 'textarea', { max: 4000 }),
      fieldRow('leadLocalEditPolicy', 'select', { hint: 'leadLocalEditHelp' }));
    for (const [value, key] of [['orchestrate_only', 'leadLocalEditOff'], ['allow_local_edit', 'leadLocalEditOn']]) {
      const option = node('option', label(key));
      option.value = value;
      fields.leadLocalEditPolicy.append(option);
    }
    const savedLocalEditPolicy = project?.leadLocalEditPolicy === 'allow_local_edit' ? 'allow_local_edit' : 'orchestrate_only';
    fields.leadLocalEditPolicy.value = savedLocalEditPolicy;
    content.append(basics, routing, guidance);

    if (!project) {
      let suggestName = true;
      let suggestSlug = true;
      fields.slug.addEventListener('input', () => { suggestSlug = false; });
      fields.name.addEventListener('input', () => {
        suggestName = false;
        if (suggestSlug) fields.slug.value = slugify(fields.name.value);
      });
      fields.primaryRepo.addEventListener('input', () => {
        const repoName = window.HubGitRepoInput.extractRepoName(fields.primaryRepo.value);
        if (suggestName) fields.name.value = repoName;
        if (suggestSlug) fields.slug.value = slugify(fields.name.value || repoName);
      });
    }
    const archive = node('input');
    archive.type = 'checkbox';
    archive.checked = Boolean(project?.archived);
    if (project) {
      const row = node('label', '', 'project-archive');
      row.append(archive, node('span', label('archived')));
      content.append(row);
    }
    const line = status();
    const activeLead = project && !project.archived && current.activeSession?.sessionId === project.coordinatorSessionId
      && current.activeSession.projectId === project.projectId && !current.activeSession.archivedAt;
    if (activeLead) {
      const sessionId = project.coordinatorSessionId;
      const leadActions = node('div', '', 'project-actions');
      const run = async (action) => {
        if (current.getActiveSessionId() !== sessionId || save.disabled) return;
        save.disabled = true;
        for (const control of leadActions.children) control.disabled = true;
        line.textContent = label('loading');
        try {
          if (action === 'switchHost') {
            const hostId = fields.defaultHostId.value;
            if (!hostId) throw new Error(label('chooseHost'));
            const data = await current.api(`${endpoint(project.projectId)}/coordinator`, {
              method: 'POST', body: JSON.stringify({ hostId }),
            });
            rememberProject(current, data.project);
            current.rememberSession(data.session);
          } else {
            await current.changePhase(action);
          }
          if (panel.isConnected) current.dialog.close();
        } catch (error) {
          line.dataset.state = 'error';
          line.textContent = error.message;
        } finally {
          save.disabled = false;
          for (const control of leadActions.children) control.disabled = false;
        }
      };
      for (const action of ['switchHost', 'compact', 'rollover']) {
        leadActions.append(button(action, () => void run(action), 'secondary'));
      }
      content.append(leadActions);
    }
    const footer = node('footer', '', 'project-editor-footer');
    const actions = node('div', '', 'project-actions project-editor-actions');
    const save = button('save', null, 'primary');
    save.type = 'submit';
    const remove = project && button('remove', () => {
      if (window.confirm(label('confirmDelete'))) void submit(true);
    }, 'danger');
    if (remove) actions.append(remove);
    actions.append(save);
    footer.append(line, actions);
    form.append(content, footer);
    panel.append(form);
    mountHostPicker(current, project, fields.primaryRepo, fields.defaultHostId);
    current.dialog.querySelector('h2').focus({ preventScroll: true });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(false);
    });

    async function submit(deleting) {
      if (save.disabled) return;
      save.disabled = true;
      if (remove) remove.disabled = true;
      line.dataset.state = 'loading';
      line.textContent = label('loading');
      try {
        const input = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
        if (project && input.leadLocalEditPolicy === savedLocalEditPolicy) delete input.leadLocalEditPolicy;
        input.additionalRepos = input.additionalRepos.split('\n').filter((repo) => repo.trim());
        input.archived = archive.checked;
        const data = await current.api(endpoint(project?.projectId), {
          method: deleting ? 'DELETE' : project ? 'PATCH' : 'POST',
          ...(deleting ? {} : { body: JSON.stringify(input) }),
        });
        if (current !== view) return;
        current.launchError = null;
        if (deleting) {
          current.projects = current.projects.filter((item) => item.projectId !== project.projectId);
          updateCockpit(current);
          renderList(current);
        } else {
          rememberProject(current, data.project);
          if (data.session) current.rememberSession(data.session);
          if (current.ledger?.projectId === project?.projectId) void refreshLedger(current);
        }
        if (!current.dialog.open || !panel.isConnected) return;
        current.dialog.close();
      } catch (error) {
        line.dataset.state = 'error';
        line.textContent = error.message;
      } finally {
        save.disabled = false;
        if (remove) remove.disabled = false;
      }
    }
  }

  function projectRepoKey(value) {
    const parser = window.HubGitRepoInput;
    const repo = parser.normalize(value)?.repo;
    return repo?.startsWith('dev.azure.com/') ? repo : parser.normalizeGithub(value);
  }

  function hostForRepo(host, repo) {
    const adoRemote = /^(?:(?:ssh\.)?dev\.azure\.com|[a-z0-9-]+\.visualstudio\.com)$/i;
    const git = repo && (host.workspaceTree || []).filter(({ workspaceId, path, git }) => workspaceId && path?.trim()
      && projectRepoKey(git?.repo) === repo && (!git.remoteHost || (repo.startsWith('dev.azure.com/')
        ? adoRemote.test(git.remoteHost) : git.remoteHost === 'github.com')))
      .sort((a, b) => Number(b.git.pushHealth === 'ok') - Number(a.git.pushHealth === 'ok')
        || Number(b.git.canCreatePr === true) - Number(a.git.canCreatePr === true)
        || a.workspaceId.localeCompare(b.workspaceId))[0]?.git;
    const sdk = host.controlPlane;
    const sdkChecks = [sdk?.sdkAvailable, host.capabilities?.sdkAvailable];
    const sdkMissing = sdkChecks.includes(false) || ['missing', 'unavailable', 'not-installed'].includes(sdk?.sdkStatus);
    const executionHealthy = !host.online || (host.adapterType === 'copilot-cli' && sdkMissing) ? false
      : host.adapterType === 'copilot-cli' && sdkChecks.includes(true) ? true : null;
    return {
      hostId: host.hostId, displayName: host.displayName || host.hostId, online: host.online, executionHealthy,
      matching: Boolean(git), pushHealth: git?.pushHealth, canCreatePr: git?.canCreatePr, memoryPct: host.loadSummary?.memoryPct,
    };
  }

  function hostBadges(host) {
    const push = host.pushHealth === 'ok' ? ['pushOk', 'positive'] : host.pushHealth === 'blocked' ? ['pushBlocked', 'danger']
      : host.pushHealth === 'warning' ? ['pushWarning', 'warning'] : ['pushUnknown'];
    const badges = [
      [host.online ? 'online' : 'offline', host.online ? 'positive' : 'neutral'],
      host.executionHealthy === true ? ['healthy', 'positive'] : host.executionHealthy === false ? ['unhealthy'] : ['unknownExecution'],
      push,
      host.canCreatePr === true ? ['prReady', 'positive'] : host.canCreatePr === false ? ['noPr'] : ['unknownPr'],
    ].map(([key, tone]) => ({ text: label(key), tone }));
    if (typeof host.memoryPct === 'number') badges.push({ text: `${label('ram')} ${host.memoryPct}%` });
    return badges;
  }

  function mountHostPicker(current, project, repoInput, select) {
    const section = node('section', '', 'project-hosts');
    const header = node('div', '', 'project-actions project-host-header');
    const line = status();
    const list = node('div', '', 'project-host-list');
    list.setAttribute('role', 'list');
    const refresh = button('refresh', () => void loadHosts(), 'secondary');
    header.append(node('h3', label('matchingHosts')), refresh);
    section.append(header, line, list);
    select.parentElement.after(section);

    const savedId = project?.defaultHostId || '';
    const savedRepo = project && projectRepoKey(project.primaryRepo);
    let hosts = [], projectMatches = [], errors = [], loading = false;
    render(savedId);
    repoInput.addEventListener('input', () => render());
    void loadHosts();

    function render(selected = select.value) {
      const repo = projectRepoKey(repoInput.value);
      const candidates = new Map(hosts.filter((host) => host.online || host.managed)
        .map((host) => [host.hostId, hostForRepo(host, repo)]));
      if (repo && repo === savedRepo) {
        for (const host of projectMatches) candidates.set(host.hostId, { ...host, matching: true });
      }
      const ordered = [...candidates.values()].sort((a, b) => Number(b.online) - Number(a.online)
        || Number(b.executionHealthy === true) - Number(a.executionHealthy === true)
        || Number(b.pushHealth === 'ok' && b.canCreatePr) - Number(a.pushHealth === 'ok' && a.canCreatePr)
        || a.displayName.localeCompare(b.displayName) || a.hostId.localeCompare(b.hostId));
      const matches = ordered.filter((host) => host.matching);
      const others = ordered.filter((host) => !host.matching);
      select.replaceChildren(new Option(label('autoHost'), ''));
      for (const [key, choices] of [['matchingHosts', matches], ['otherHosts', others]]) {
        if (!choices.length) continue;
        const group = node('optgroup');
        group.label = label(key);
        group.append(...choices.map((host) => new Option([
          `${host.displayName || host.hostId} (${host.hostId})`, ...hostBadges(host).map(({ text }) => text),
        ].join(' · '), host.hostId)));
        select.append(group);
      }
      for (const id of new Set([savedId, selected])) {
        if (id && !candidates.has(id)) select.append(new Option(`${id} · ${label('savedHostUnavailable')}`, id));
      }
      select.value = selected;

      line.dataset.state = errors.length && !loading ? 'error' : '';
      line.textContent = loading ? label('loading') : errors.length ? errors.join(' ')
        : !repo ? label('enterRepo') : matches.length ? '' : label(others.length ? 'noMatch' : 'noListedHosts');
      list.replaceChildren(...matches.map((host) => {
        const card = node('div', '', 'project-host-card');
        card.setAttribute('role', 'listitem');
        const identity = node('div', '', 'project-host-identity');
        identity.append(node('strong', host.displayName || host.hostId), node('small', host.hostId));
        const badges = node('div', '', 'project-host-badges');
        for (const { text, tone } of hostBadges(host)) {
          const chip = node('span', text, 'project-host-badge');
          if (tone) chip.dataset.tone = tone;
          badges.append(chip);
        }
        card.append(identity, button('useHost', () => { select.value = host.hostId; select.focus(); }, 'secondary'), badges);
        return card;
      }));
    }

    async function loadHosts() {
      if (loading) return;
      loading = true;
      refresh.setAttribute('aria-disabled', 'true');
      render();
      const requests = [current.api('/api/hosts')];
      if (project) requests.push(current.api(`${endpoint(project.projectId)}/hosts`));
      const [all, matching] = await Promise.allSettled(requests);
      if (!section.isConnected || !current.dialog.open) return;
      errors = [];
      if (all.status === 'fulfilled') hosts = all.value.hosts;
      else errors.push(`${label('hostListError')} ${all.reason.message}`);
      if (matching?.status === 'fulfilled') projectMatches = matching.value.matchingHosts;
      else if (matching) errors.push(`${label('hostMatchError')} ${matching.reason.message}`);
      loading = false;
      refresh.removeAttribute('aria-disabled');
      render();
    }
  }

  function openMemory(current, project) {
    const panel = show(current, `${label('memory')} · ${project.name}`, 'memory');
    panel.classList.add('sm-memory-section');
    void window.HubMemory.mount(panel, { api: current.api, project, prefix: 'project-memory-panel' }).load();
  }

  for (const [key, open] of [['inbox', openLedger], ['memory', openMemory], ['settings', openEditor]]) {
    controls[key]?.addEventListener('click', () => { if (view?.active) open(view, view.active); });
  }
  window.HubProjects = {
    section, reset, refreshLedger, setCollapsed, isCollapsed: () => view?.collapsed ?? true,
    takeLocalEditOverride: localEditOverride.take,
    remember(project) { if (view && project) rememberProject(view, project); },
  };
})();

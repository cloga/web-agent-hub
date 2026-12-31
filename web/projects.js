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
    guidance: ['Description & instructions', '描述与项目规则'], repositories: ['Project & repositories', '项目与仓库'],
    leadLocalEditPolicy: ['Allow Project Lead to edit and run commands locally', '允许 Project Lead 本机直接编辑/运行命令'],
    leadLocalEditHelp: ['Off: local writes and commands are blocked; dispatch coding and tests to isolated worktrees. On: this Project Lead can edit and run commands locally within the selected execution mode.',
      '关闭：硬拦截本机编辑与命令，改代码、跑测试须派发到独立 worktree。开启：该项目的 Lead 可按所选执行模式在本机编辑和运行命令。'],
    leadLocalEditOff: ['Off · orchestration only', '关闭 · 仅编排'],
    leadLocalEditOn: ['On · allow local execution', '开启 · 允许本机执行'],
    leadLocalEditOnce: ['Allow local execution this turn', '本轮允许本机执行'],
    defaultHostId: ['Preferred host', '首选宿主机'], autoHost: ['Automatic (no preference)', '自动选择（不指定）'],
    hostHelp: ['Save to set the preference, or switch the current chat without changing it.', '保存会更新首选宿主，也可只切换当前会话。'],
    savedHostUnavailable: ['Not in the current host list', '不在当前宿主机列表中'],
    archived: ['Archived', '已归档'], save: ['Save', '保存'], remove: ['Delete project', '删除项目'],
    confirmDelete: ['Delete this project? Its chat history will be kept.', '删除此项目？历史对话会保留。'],
    inbox: ['Project Decision Inbox', '项目决策收件箱'], memory: ['Project Memory', '项目记忆'],
    noHost: ['No healthy online host has the primary repository. Check matching hosts and the preferred host.',
      '没有健康在线的宿主机匹配主仓库。请检查匹配的宿主机和首选宿主机。'],
    unarchive: ['Unarchive this project in Settings to open its chat.', '请在项目设置中取消归档，再打开会话。'],
    online: ['Online', '在线'], offline: ['Offline', '离线'],
    healthy: ['Execution ready', '可执行'], unhealthy: ['Execution unavailable', '暂不可执行'],
    unknownExecution: ['Execution unknown', '执行状态未知'],
    matchingHosts: ['Matching hosts', '匹配的宿主机'], otherHosts: ['Other hosts', '其他宿主机'], useHost: ['Set as preferred', '设为首选'],
    switchNow: ['Switch now', '立即切换'], additionalOnly: ['Additional repo only', '仅匹配附加仓库'],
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
  const t = window.SidebarI18n.t;
  const endpoint = (id) => `/api/projects${id ? `/${encodeURIComponent(id)}` : ''}`;
  const foldStorageKey = 'hub_projects_fold_v1';
  const controls = Object.fromEntries(['inbox', 'memory', 'settings'].map((key) => [key, document.getElementById(`project-${key}-btn`)]));
  const badge = document.getElementById('project-inbox-badge');
  const overrideChip = document.getElementById('project-local-edit-once');
  const localEditOverride = createLocalEditOverride(overrideChip, overrideChip.querySelector('input'), overrideChip.querySelector('span'));
  let view;

  function createLocalEditOverride(chip, checkbox, text) {
    let sessionId;
    return {
      render(session, project) {
        const nextId = project && session?.sessionRole === 'project_coordinator' && !session.isSuperMaster
          && !session.rolloverTargetId && session.scopeKind !== 'fleet_ops' && session.memberId === project.ownerMemberId
          && project.leadLocalEditPolicy !== 'allow_local_edit' ? session.sessionId : '';
        if (nextId !== sessionId || !nextId) checkbox.checked = false;
        sessionId = nextId;
        chip.hidden = !sessionId;
        text.textContent = label('leadLocalEditOnce');
      },
      take(targetSessionId) {
        if (!sessionId || targetSessionId !== sessionId || !checkbox.checked) return false;
        checkbox.checked = false;
        return true;
      },
    };
  }

  function node(tag, text, className) {
    return window.HubDom.node(tag, text, className);
  }

  function button(key, action, variant) {
    return window.HubDom.button(label(key), action, {
      className: variant ? `project-button project-button-${variant}` : 'project-button',
    });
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
    try { const a = localStorage.getItem('hub_sidebar_expanded_section_v1'); return a ? a !== 'projects' : localStorage.getItem(foldStorageKey) !== 'false'; }
    catch { return true; }
  }

  function setCollapsed(value) {
    const next = Boolean(value);
    if (view?.collapsed === next) return;
    if (view) view.collapsed = next;
    try { localStorage.setItem(foldStorageKey, String(next)); } catch { /* ignore */ }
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
      settings.setAttribute('aria-label', current.settingsTitle(project));
      settings.title = settings.getAttribute('aria-label');
      row.append(item, settings);
      if (current.launchError?.projectId === project.projectId) {
        row.append(node('p', current.launchError.message, 'project-status project-row-error'));
      }
      current.list.append(row);
    }
    current.renderManaged?.();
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

  function section({ member, activeSession, hasActive = false, createSidebarSection, createSidebarAddButton, icon, ...actions }) {
    if (member?.role !== 'owner') { reset(); return null; }
    if (view?.memberId !== member.memberId) {
      reset();
      const dialog = node('dialog', '', 'project-dialog');
      dialog.setAttribute('aria-labelledby', 'project-dialog-title');
      const current = { memberId: member.memberId, ...actions, dialog, projects: [], collapsed: loadCollapsed() };
      view = current;
      current.list = node('div', '', 'project-list');
      current.list.id = 'sidebar-project-list';
      document.body.append(dialog);
    }
    const current = view;
    if (activeSession?.sessionRole === 'project_coordinator' && activeSession.sessionId !== current.activeSession?.sessionId) {
      actions.onExpandSection ? actions.onExpandSection('projects') : setCollapsed(false);
    }
    current.activeSession = activeSession;
    const { section, header, disclosure } = createSidebarSection({
      key: 'projects', className: 'project-section', icon: icon(), collapsed: current.collapsed,
      count: current.loaded && !current.error ? current.projects.length : '', setCollapsed,
      hasActive: Boolean(hasActive),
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

  function show(current, title, kind) {
    const heading = node('h2', title);
    heading.id = 'project-dialog-title';
    const top = node('header', '', 'project-actions project-dialog-header');
    const editing = kind === 'create';
    if (editing) heading.tabIndex = -1;
    top.append(heading, button('close', () => current.dialog.close(), editing ? 'secondary' : undefined));
    const body = node('div', '', 'project-panel');
    const { dialog } = current;
    dialog.dataset.panel = kind;
    dialog.replaceChildren(top, body);
    if (!dialog.open) dialog.showModal();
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
      if (key === 'settings' && !project) continue;
      const title = key === 'settings' ? current.settingsTitle(project) : label(key);
      control.setAttribute('aria-label', title);
      control.title = title;
    }
    if (changed) {
      updateBadge(current);
      void refreshLedger(current);
    }
    return changed;
  }

  function updateBadge(current) {
    if (!badge) return;
    const count = window.HubWorkflowUI?.countNeedsInput?.(current.ledger?.projectId) || 0;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
  }

  function refreshLedger(current = view) {
    const ledger = current?.ledger;
    if (!ledger || ledger.pending) return ledger?.pending;
    ledger.pending = (async () => {
      try {
        const [{ orders }] = await Promise.all([current.readLedger(ledger.projectId), window.HubWorkflowUI?.fetchRuns(ledger.projectId, current.api).catch(() => {})]);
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
    const tabs = Object.assign(node('div', '', 'sm-ledger-filters'), { id: 'project-inbox-tabs' });
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', label('inbox'));
    const list = Object.assign(node('div', '', 'sm-ledger-list'), { id: 'project-inbox-list' });
    list.setAttribute('role', 'list');
    const refresh = async () => {
      if (ledger.pending) await ledger.pending;
      if (current.ledger === ledger) await refreshLedger(current);
    };
    panel.append(button('refresh', () => { line.textContent = label('loading'); void refresh(); }), line, tabs, list);
    window.HubWorkflowUI?.mountIntoLedgerModal(panel, { projectId: project.projectId, apiFetch: current.api, lang: window.SidebarI18n.getLanguage(), onBadgeChange: () => updateBadge(current) });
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
    const panels = project && Object.fromEntries(['host', 'scope', 'policy'].map((key) => [key, node('div', '', 'sm-settings-section')]));
    const panel = panels?.scope || show(current, t('newProject'), 'create');
    const form = node('form', '', 'project-editor');
    if (project) form.id = 'lead-project-form';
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
    const repoRow = fieldRow('primaryRepo', 'input', { max: 1024, required: true, hint: 'repoHelp' });
    const hostRow = fieldRow('defaultHostId', 'select', { hint: project ? 'hostHelp' : undefined });
    const extraRepoRow = fieldRow('additionalRepos', 'textarea', { max: 5124 });
    const routing = group('routing', repoRow, ...(project ? [] : [hostRow]), extraRepoRow);
    const guidance = group('guidance', fieldRow('description', 'textarea', { max: 400 }),
      fieldRow('instructions', 'textarea', { max: 4000 }));
    const localEdit = fieldRow('leadLocalEditPolicy', 'select', { hint: 'leadLocalEditHelp' });
    for (const [value, key] of [['orchestrate_only', 'leadLocalEditOff'], ['allow_local_edit', 'leadLocalEditOn']]) {
      const option = node('option', label(key));
      option.value = value;
      fields.leadLocalEditPolicy.append(option);
    }
    const savedLocalEditPolicy = project?.leadLocalEditPolicy === 'allow_local_edit' ? 'allow_local_edit' : 'orchestrate_only';
    fields.leadLocalEditPolicy.value = savedLocalEditPolicy;
    content.append(basics, routing, guidance);
    if (!project) content.append(localEdit);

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
    const line = status();
    const footer = node('footer', '', 'project-editor-footer');
    const actions = node('div', '', 'project-actions project-editor-actions');
    const save = button('save', null, 'primary');
    save.type = 'submit';
    const remove = project && button('remove', () => {
      if (window.confirm(label('confirmDelete'))) void submit(true);
    }, 'danger');
    actions.append(save);
    footer.append(line, actions);
    form.append(content);
    panel.append(form);
    let close = () => current.dialog.close();
    if (project) {
      panel.prepend(node('h4', label('repositories'), 'sm-policy-section-title'));
      const archiveLabel = node('label', '', 'project-archive');
      archiveLabel.append(archive, node('span', label('archived')));
      const danger = node('div', '', 'project-actions project-danger-zone');
      danger.append(archiveLabel, remove);
      content.append(danger);
      save.setAttribute('form', form.id);
      panels.host.append(hostRow);
      const inherited = node('div', '', 'sm-settings-section');
      const memory = node('details', '', 'sm-memory-section');
      memory.append(node('summary', t('coordinatorMemory')));
      memory.addEventListener('toggle', () => {
        if (memory.open && !memory.querySelector('.coordinator-memory-content')) {
          const contents = node('div', '', 'coordinator-memory-content');
          memory.append(contents);
          void window.HubMemory.mount(contents, { api: current.api, project, prefix: 'lead-settings-memory' }).load();
        }
      });
      panels.policy.append(node('h4', t('coordinatorPolicy'), 'sm-policy-section-title'), localEdit, inherited, memory, footer);
      close = current.openSettings(project, panels);
      void renderInheritedPolicy(current, inherited);
    } else {
      form.append(footer);
      current.dialog.querySelector('h2').focus({ preventScroll: true });
    }
    mountHostPicker(current, project, fields.primaryRepo, fields.defaultHostId, save);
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
          if (data.session) current.rememberSession(data.session, data.queue);
          if (current.ledger?.projectId === project?.projectId) void refreshLedger(current);
          if (data.placementWarning) {
            line.dataset.state = 'error';
            line.textContent = t('coordinatorPlacementDeferred');
            return;
          }
        }
        if (panel.isConnected) close();
      } catch (error) {
        line.dataset.state = 'error';
        line.textContent = error.message;
      } finally {
        save.disabled = false;
        if (remove) remove.disabled = false;
      }
    }
  }

  async function renderInheritedPolicy(current, panel) {
    const title = current.chiefRole();
    panel.append(node('h5', t('coordinatorInherited', title), 'sm-policy-section-title'));
    try {
      const { policy, actions } = await current.api('/api/super-master/policy');
      if (!panel.isConnected) return;
      const list = node('dl', '', 'coordinator-inherited');
      const add = (name, value) => list.append(node('dt', name), node('dd', value || t('coordinatorNone')));
      add(t('coordinatorDelegation'), t(`coordinatorDelegation_${policy.delegationMode === 'prefer_delegate' ? 'prefer_delegate' : 'strict'}`));
      add(t('coordinatorVerification'), t(`coordinatorVerification_${policy.verificationMode === 'light' ? 'light' : 'strict'}`));
      add(t('coordinatorActionRules'), Object.entries(policy.actionRules || {}).filter(([, decision]) => ['confirm', 'deny'].includes(decision))
        .map(([key, decision]) => {
          const copyKey = `coordinatorAction_${key}`;
          const action = window.SidebarI18n.has(copyKey) ? t(copyKey) : actions?.find((item) => item.key === key)?.label || key;
          return `${action}: ${t(`coordinatorDecision_${decision}`)}`;
        }).join('\n'));
      add(t('coordinatorCustom'), policy.customGuards?.join('\n'));
      add(t('coordinatorPacks'), policy.capabilityPacks?.filter((pack) => pack.enabled !== false).map((pack) => pack.repo).join('\n'));
      panel.append(list);
    } catch (error) {
      if (panel.isConnected) panel.append(node('p', t('coordinatorReadPolicyFailed', error.message), 'error-text'));
    }
  }

  function projectRepoKey(value) {
    const parser = window.HubGitRepoInput;
    const repo = parser.normalize(value)?.repo;
    return repo?.startsWith('dev.azure.com/') ? repo : parser.normalizeGithub(value);
  }

  function evaluateHostExecutionHealth(host) {
    if (!host?.online || ['unhealthy', 'failed', 'unreachable', 'error'].some((s) => [host.health, host.status].includes(s))) return false;
    const sdk = host.controlPlane, checks = [sdk?.sdkAvailable, host.capabilities?.sdkAvailable];
    const missing = checks.includes(false) || ['missing', 'unavailable', 'not-installed'].includes(sdk?.sdkStatus);
    if (host.adapterType === 'copilot-cli') return missing ? false : checks.includes(true) ? true : null;
    if (host.adapterType === 'dsh') return missing ? false : (checks.includes(true) || (Array.isArray(host.models) && host.models.length > 0)) ? true : null;
    return null;
  }

  function hostForRepo(host, repo) {
    const adoRemote = /^(?:(?:ssh\.)?dev\.azure\.com|[a-z0-9-]+\.visualstudio\.com)$/i;
    const git = repo && (host.workspaceTree || []).filter(({ workspaceId, path, git }) => workspaceId && path?.trim()
      && projectRepoKey(git?.repo) === repo && (!git.remoteHost || (repo.startsWith('dev.azure.com/')
        ? adoRemote.test(git.remoteHost) : ['github.com', 'ssh.github.com'].includes(git.remoteHost))))
      .sort((a, b) => Number(b.git.pushHealth === 'ok') - Number(a.git.pushHealth === 'ok')
        || Number(b.git.canCreatePr === true) - Number(a.git.canCreatePr === true)
        || a.workspaceId.localeCompare(b.workspaceId))[0]?.git;
    return {
      hostId: host.hostId, displayName: host.displayName || host.hostId, online: host.online,
      executionHealthy: evaluateHostExecutionHealth(host),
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

  function mountHostPicker(current, project, repoInput, select, save) {
    const section = node('section', '', 'project-hosts');
    const header = node('div', '', 'project-actions project-host-header');
    const line = status();
    const list = node('div', '', 'project-host-list');
    list.setAttribute('role', 'list');
    const refresh = button('refresh', () => void loadHosts(), 'secondary');
    header.append(node('h3', label('matchingHosts')), refresh);
    section.append(header, line, list);
    const hostRow = select.parentElement;
    hostRow.after(section);
    const hosting = node('p', '', 'coordinator-current-host');
    hosting.setAttribute('role', 'status');
    const feedback = status();
    const canSwitch = Boolean(project?.coordinatorSessionId && !project.archived);
    const controls = node('div', '', 'project-actions coordinator-host-controls');
    const swap = node('button', t('coordinatorSwitch'), 'btn-secondary');
    swap.type = 'button';
    swap.addEventListener('click', () => void changeHost(select.value, false));
    if (project) {
      select.classList.add('sm-settings-host-select');
      hostRow.before(hosting);
      select.before(controls);
      controls.append(select);
      if (canSwitch) controls.append(swap);
      section.before(feedback);
    }

    let savedId = project?.defaultHostId || '';
    const savedRepo = project && projectRepoKey(project.primaryRepo);
    let hosts = [], projectMatches = [], boundHost, errors = [], loading = false, changing = false, hasMatches = false;
    let eligibleIds = new Set();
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
      const authoritative = Boolean(project && repo && repo === savedRepo && hasMatches);
      eligibleIds = new Set((authoritative ? projectMatches.filter((host) => host.primaryMatch && host.executionHealthy)
        : matches.filter((host) => !canSwitch && host.online && host.executionHealthy !== false)).map((host) => host.hostId));
      select.replaceChildren(new Option(project ? t('coordinatorLeadAutomatic') : label('autoHost'), ''));
      for (const [key, choices] of [['matchingHosts', matches], ['otherHosts', others]]) {
        if (!choices.length) continue;
        const group = node('optgroup');
        group.label = label(key);
        group.append(...choices.map((host) => {
          const option = new Option([
            `${host.displayName || host.hostId} (${host.hostId})`,
            ...(host.primaryMatch === false ? [label('additionalOnly')] : []), ...hostBadges(host).map(({ text }) => text),
          ].join(' · '), host.hostId);
          option.disabled = Boolean(project && !eligibleIds.has(host.hostId));
          return option;
        }));
        select.append(group);
      }
      for (const id of new Set([savedId, selected])) {
        if (id && !candidates.has(id)) {
          const option = new Option(`${id} · ${label('savedHostUnavailable')}`, id);
          option.disabled = Boolean(project);
          select.append(option);
        }
      }
      select.value = selected;
      if (project) {
        const known = current.getSessions().find((item) => item.sessionId === project.coordinatorSessionId);
        const id = boundHost?.hostId || known?.hostId;
        hosting.dataset.state = id && !boundHost?.eligible ? 'warning' : '';
        hosting.textContent = id ? `${t('coordinatorCurrentHost', boundHost?.displayName || id)} · ${t(boundHost?.eligible
          ? 'coordinatorReady' : 'coordinatorProjectHostIssue')}` : canSwitch && loading ? label('loading') : t('coordinatorNoBinding');
        syncSwitchButton();
      }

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
        if (host.primaryMatch === false) badges.append(node('span', label('additionalOnly'), 'project-host-badge'));
        const actions = node('div', '', 'project-actions project-host-card-actions');
        const prefer = button('useHost', () => {
          select.value = host.hostId;
          if (project) void changeHost(host.hostId, true);
          else select.focus();
        }, 'secondary');
        prefer.disabled = Boolean(project && (!eligibleIds.has(host.hostId) || changing));
        actions.append(prefer);
        if (canSwitch) {
          const now = button('switchNow', () => void changeHost(host.hostId, false), 'secondary');
          now.disabled = !eligibleIds.has(host.hostId) || changing;
          actions.append(now);
        }
        card.append(identity, actions, badges);
        return card;
      }));
    }

    select.addEventListener('change', syncSwitchButton);

    function syncSwitchButton() {
      swap.disabled = changing || loading || (select.value !== '' && !eligibleIds.has(select.value));
    }

    async function changeHost(hostId, prefer) {
      if (changing || save.disabled || (hostId && !eligibleIds.has(hostId))) return;
      changing = true;
      save.disabled = true;
      feedback.dataset.state = '';
      feedback.textContent = label('loading');
      render();
      try {
        const request = endpoint(project.projectId);
        const data = await current.api(prefer ? request : `${request}/coordinator`, {
          method: prefer ? 'PATCH' : 'POST',
          body: JSON.stringify(prefer ? { defaultHostId: hostId }
            : { action: 'switchHost', fromSessionId: project.coordinatorSessionId, hostId }),
        });
        if (current !== view) return;
        if (prefer) savedId = data.project.defaultHostId;
        rememberProject(current, data.project);
        if (data.session) {
          current.rememberSession(data.session, data.queue);
          const selectedHost = projectMatches.find((host) => host.hostId === data.session.hostId);
          boundHost = { hostId: data.session.hostId, displayName: selectedHost?.displayName, eligible: true };
        }
        if (data.placementWarning) {
          feedback.dataset.state = 'error';
          feedback.textContent = t('coordinatorPlacementDeferred');
        } else {
          feedback.textContent = t(prefer && !data.session ? 'coordinatorSaved' : 'coordinatorHostSwitched');
        }
        await loadHosts();
      } catch (error) {
        feedback.dataset.state = 'error';
        feedback.textContent = error.code === 'PROJECT_NO_HOST' ? label('noHost') : error.message;
      } finally {
        changing = false;
        save.disabled = false;
        render();
      }
    }

    async function loadHosts() {
      if (loading) return;
      loading = true;
      refresh.setAttribute('aria-disabled', 'true');
      render();
      const requests = [current.api('/api/hosts')];
      if (project) requests.push(current.api(`${endpoint(project.projectId)}/hosts`));
      const [all, matching] = await Promise.allSettled(requests);
      if (!section.isConnected || (!project && !current.dialog.open)) return;
      errors = [];
      if (all.status === 'fulfilled') hosts = all.value.hosts;
      else errors.push(`${label('hostListError')} ${all.reason.message}`);
      if (matching?.status === 'fulfilled') {
        hasMatches = true;
        projectMatches = matching.value.matchingHosts;
        boundHost = matching.value.currentHost;
      }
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

  function renderManaged(panel, close) {
    const current = view;
    if (!current) return;
    current.renderManaged = () => {
      if (panel.closest('dialog').dataset.scope !== 'chief' || !panel.closest('dialog').open) return;
      const header = node('div', '', 'project-actions project-host-header');
      const add = node('button', '+', 'project-button project-button-secondary');
      add.type = 'button';
      add.setAttribute('aria-label', t('newProject'));
      add.title = t('newProject');
      add.addEventListener('click', () => { close(); openEditor(current); });
      header.append(node('h4', t('coordinatorManaged'), 'sm-policy-section-title'), add);
      const list = node('div', '', 'project-list');
      if (!current.projects.length) list.append(node('p', current.error || (current.loading ? label('loading') : t('emptyProjects')), 'project-status'));
      for (const project of current.projects) {
        const item = node('button', '', 'project-list-item');
        item.type = 'button';
        item.append(node('span', project.name, 'project-row-name'),
          node('small', `${displayRepo(project.primaryRepo)}${project.archived ? ` · ${label('archived')}` : ''}`, 'project-row-repo'));
        item.addEventListener('click', () => { close(); void launchProject(current, project); });
        list.append(item);
      }
      panel.replaceChildren(header, list);
    };
    current.renderManaged();
  }

  for (const [key, open] of [['inbox', openLedger], ['memory', openMemory], ['settings', openEditor]]) {
    controls[key]?.addEventListener('click', () => { if (view?.active) open(view, view.active); });
  }
  window.HubProjects = {
    section, reset, refreshLedger, renderManaged, setCollapsed, isCollapsed: () => (view ? view.collapsed : loadCollapsed()), evaluateHostExecutionHealth,
    takeLocalEditOverride: localEditOverride.take, updateBadge: () => view && updateBadge(view),
    remember(project) { if (view && project) rememberProject(view, project); },
  };
})();

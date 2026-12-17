(() => {
  'use strict';

  const copy = {
    projects: ['Projects', '项目'], create: ['New project', '新建项目'], edit: ['Edit project', '编辑项目'],
    close: ['Close', '关闭'], refresh: ['Refresh', '刷新'],
    empty: ['No projects yet.', '还没有项目。'], loading: ['Loading…', '正在加载…'],
    name: ['Name', '名称'], slug: ['Slug', '短标识'], primaryRepo: ['Primary repository', '主仓库'],
    additionalRepos: ['Additional repositories (one per line)', '附加仓库（每行一个）'],
    repoPlaceholder: ['e.g. https://github.com/owner/name', '例如 https://github.com/owner/name'],
    repoHelp: ['Use owner/name or a full GitHub or Azure DevOps Git URL.', '支持 owner/name 或完整的 GitHub、Azure DevOps Git 地址。'],
    slugHelp: ['1–64 lowercase letters, digits or hyphens.', '1–64 个小写字母、数字或连字符。'],
    description: ['Description', '描述'], instructions: ['Project instructions (do not enter credentials)', '项目规则（请勿输入凭据）'],
    defaultHostId: ['Preferred host ID (optional)', '首选宿主机 ID（可选）'],
    archived: ['Archived', '已归档'], save: ['Save', '保存'], remove: ['Delete project', '删除项目'],
    confirmDelete: ['Delete this project? Its chat history will be kept.', '删除此项目？历史对话会保留。'],
    inbox: ['Project Decision Inbox', '项目决策收件箱'], memory: ['Project Memory', '项目记忆'],
    settings: ['Project Settings & Hosts', '项目设置与宿主机'],
    noHost: ['No healthy online host has the primary repository. Check matching hosts and the preferred host ID.',
      '没有健康在线的宿主机匹配主仓库。请检查匹配的宿主机和首选宿主机 ID。'],
    unarchive: ['Unarchive this project in Settings to open its chat.', '请在项目设置中取消归档，再打开会话。'],
    online: ['Online', '在线'], offline: ['Offline', '离线'], unhealthy: ['Execution unavailable', '暂不可执行'],
    matchingHosts: ['Matching hosts', '匹配的宿主机'], useHost: ['Use host', '设为首选'],
    none: ['None', '无'], prReady: ['PR ready', '可创建 PR'], noPr: ['PR unavailable', '无法创建 PR'],
    inherited: ['Inherited global memory (read-only)', '继承的全局记忆（只读）'],
    capacity: ['Active entries / Limit per repository', '活跃条目 / 每仓库上限'],
    scope: ['Repository', '仓库'], category: ['Category', '分类'], title: ['Title', '标题'], content: ['Memory (no credentials)', '记忆内容（请勿输入凭据）'],
    addMemory: ['Add memory', '新增记忆'], editMemory: ['Edit memory', '编辑记忆'], archiveMemory: ['Archive', '归档'],
    pin: ['Pin', '置顶'], unpin: ['Unpin', '取消置顶'], cancel: ['Cancel', '取消'],
    preference: ['Preference', '用户偏好'], decision: ['Decision', '长期决策'],
    cluster_lesson: ['Cluster lesson', '集群经验'], routing_rule: ['Routing rule', '路由规则'],
  };
  const label = (key) => copy[key][window.SidebarI18n?.getLanguage() === 'en' ? 0 : 1];
  const endpoint = (id) => `/api/projects${id ? `/${encodeURIComponent(id)}` : ''}`;
  const controls = Object.fromEntries(['inbox', 'memory', 'settings'].map((key) => [key, document.getElementById(`project-${key}-btn`)]));
  const badge = document.getElementById('project-inbox-badge');
  let view;

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function button(key, action) {
    const control = node('button', label(key), 'project-button');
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
    for (const control of Object.values(controls)) control?.classList.add('hidden');
  }

  function renderList(current) {
    current.details.firstElementChild.textContent = label('projects');
    current.add.textContent = label('create');
    current.list.replaceChildren();
    if (!current.projects.length && !current.error && current.loaded) {
      current.list.append(node('p', label('empty'), 'project-status'));
    }
    if (current.error) {
      current.list.append(node('p', current.error, 'project-status'), button('refresh', () => void load(current)));
    }
    for (const project of current.projects) {
      const row = node('div', '', 'project-list-row');
      const item = node('button', '', 'project-list-item');
      item.type = 'button';
      item.append(node('strong', project.name), node('small',
        `${project.primaryRepo}${project.archived ? ` · ${label('archived')}` : ''}`));
      if (current.active?.projectId === project.projectId) item.setAttribute('aria-current', 'true');
      item.disabled = current.launch?.projectId === project.projectId;
      item.addEventListener('click', () => void launchProject(current, project));
      const settings = button('settings', () => openEditor(current, project));
      settings.replaceChildren(controls.settings?.querySelector('svg')?.cloneNode(true) || node('span', '…'));
      settings.classList.add('project-row-settings');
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
    current.loaded = true;
    current.error = '';
    current.list.replaceChildren(node('p', label('loading'), 'project-status'));
    try {
      const { projects } = await current.api(endpoint());
      if (view === current) {
        current.projects = projects;
        updateCockpit(current);
      }
    } catch (error) {
      current.error = error.message;
    }
    if (view === current) renderList(current);
  }

  function section({ member, activeSession, ...actions }) {
    if (member?.role !== 'owner') { reset(); return null; }
    if (view?.memberId !== member.memberId) {
      reset();
      const details = node('details', '', 'sidebar-section project-section');
      const dialog = node('dialog', '', 'project-dialog');
      dialog.setAttribute('aria-labelledby', 'project-dialog-title');
      dialog.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && !dialog.matches(':modal')) {
          event.stopPropagation();
          dialog.close();
        }
      });
      const current = { memberId: member.memberId, ...actions, details, dialog, projects: [] };
      view = current;
      current.list = node('div', '', 'project-list');
      current.add = button('create', () => openEditor(current));
      details.append(node('summary'), current.list, current.add);
      details.addEventListener('toggle', () => {
        if (details.open && !current.loaded) void load(current);
      });
      document.body.append(dialog);
    }
    view.activeSession = activeSession;
    if (activeSession?.sessionRole === 'project_coordinator' && !view.loaded) {
      view.details.open = true;
      void load(view);
    }
    const changed = updateCockpit(view);
    if (view.language !== window.SidebarI18n?.getLanguage()) {
      view.language = window.SidebarI18n?.getLanguage();
      renderList(view);
    } else if (changed) renderList(view);
    return view.details;
  }

  function show(current, title, kind = 'settings') {
    const heading = node('h2', title);
    heading.id = 'project-dialog-title';
    const top = node('header', '', 'project-actions project-dialog-header');
    top.append(heading, button('close', () => current.dialog.close()));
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
    if (changed) current.ledger = project ? { projectId: project.projectId, orders: [] } : null;
    for (const [key, control] of Object.entries(controls)) {
      if (!control) continue;
      control.classList.toggle('hidden', !project);
      control.setAttribute('aria-label', label(key));
      control.title = label(key);
    }
    if (changed) {
      if (project) current.details.open = true;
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

  function openEditor(current, project) {
    const panel = show(current, project ? `${label('settings')} · ${project.name}` : label('create'), project ? 'settings' : 'create');
    const form = node('form', '', 'project-form');
    const fields = {};
    for (const [key, long, max, required] of [
      ['name', false, 80, true], ['slug', false, 64, true], ['primaryRepo', false, 1024, true],
      ['description', true, 400, false], ['additionalRepos', true, 5124, false],
      ['instructions', true, 4000, false], ['defaultHostId', false, 64, false],
    ]) {
      const field = node(long ? 'textarea' : 'input');
      field.name = key;
      field.maxLength = max;
      field.required = required;
      if (long) field.rows = key === 'instructions' ? 4 : 2;
      if (key === 'slug') {
        field.pattern = '[a-z0-9\\-]{1,64}';
        field.placeholder = 'my-project';
      }
      if (key === 'primaryRepo' || key === 'additionalRepos') field.placeholder = label('repoPlaceholder');
      if (key === 'primaryRepo') field.readOnly = Boolean(project?.coordinatorSessionId);
      field.value = key === 'additionalRepos' ? (project?.additionalRepos || []).join('\n') : project?.[key] || '';
      fields[key] = field;
      const row = node('label', label(key));
      row.append(field);
      if (key === 'slug' || key === 'primaryRepo') {
        const hint = node('small', label(key === 'slug' ? 'slugHelp' : 'repoHelp'));
        hint.id = `project-${key}-help`;
        field.setAttribute('aria-describedby', hint.id);
        row.append(hint);
      }
      if (key === 'additionalRepos') field.setAttribute('aria-describedby', 'project-primaryRepo-help');
      form.append(row);
    }
    if (!project) {
      let suggestSlug = true;
      fields.slug.addEventListener('input', () => { suggestSlug = false; });
      fields.name.addEventListener('input', () => {
        if (suggestSlug) fields.slug.value = fields.name.value.normalize('NFKD').replace(/\p{M}/gu, '')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 64).replace(/-$/, '');
      });
    }
    const archive = node('input');
    archive.type = 'checkbox';
    archive.checked = Boolean(project?.archived);
    if (project) {
      const row = node('label', '', 'project-actions');
      row.append(archive, node('span', label('archived')));
      form.append(row);
    }
    const line = status();
    const controls = node('div', '', 'project-actions');
    const save = button('save');
    save.type = 'submit';
    const remove = button('remove', () => {
      if (window.confirm(label('confirmDelete'))) void submit(true);
    });
    controls.append(save);
    if (project) controls.append(remove);
    form.append(line, controls);
    panel.append(form);
    if (project) renderHosts(current, project, panel, fields.defaultHostId);
    fields.name.focus();
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(false);
    });

    async function submit(deleting) {
      save.disabled = remove.disabled = true;
      line.textContent = label('loading');
      try {
        const input = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value]));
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
          if (current.ledger?.projectId === project?.projectId) void refreshLedger(current);
        }
        if (!current.dialog.open || !panel.isConnected) return;
        current.dialog.close();
      } catch (error) {
        line.textContent = error.message;
      } finally {
        save.disabled = remove.disabled = false;
      }
    }
  }

  function renderHosts(current, project, panel, preferredHost) {
    const group = node('section');
    const line = status();
    const list = node('ul');
    panel.prepend(group);
    group.append(node('h3', label('matchingHosts')), button('refresh', () => void loadHosts()), line, list);
    void loadHosts();

    async function loadHosts() {
      line.textContent = label('loading');
      try {
        const { matchingHosts } = await current.api(`${endpoint(project.projectId)}/hosts`);
        line.textContent = matchingHosts.length ? '' : label('noHost');
        list.replaceChildren(...matchingHosts.map((host) => {
          const item = node('li');
          item.append(node('span', [
            `${host.displayName} (${host.hostId})`, label(host.online ? 'online' : 'offline'),
            host.online && !host.executionHealthy ? label('unhealthy') : '', host.pushHealth,
            label(host.canCreatePr ? 'prReady' : 'noPr'), typeof host.memoryPct === 'number' ? `RAM ${host.memoryPct}%` : '',
          ].filter(Boolean).join(' · ')));
          if (host.executionHealthy) item.append(button('useHost', () => { preferredHost.value = host.hostId; preferredHost.focus(); }));
          return item;
        }));
      } catch (error) { line.textContent = error.message; }
    }
  }

  function openMemory(current, project) {
    const path = `${endpoint(project.projectId)}/memories`;
    const panel = show(current, `${label('memory')} · ${project.name}`, 'memory');
    const line = status();
    const errorLine = status();
    errorLine.setAttribute('role', 'alert');
    const list = node('div', '', 'sm-memory-list');
    const inherited = node('details');
    const inheritedList = node('div', '', 'sm-memory-list');
    inherited.append(node('summary', label('inherited')), inheritedList);
    const form = node('form', '', 'project-form');
    const scope = field('select', 'scope');
    for (const repo of [project.primaryRepo, ...project.additionalRepos]) scope.add(new Option(repo, `repo:${repo}`));
    const category = field('select', 'category');
    for (const key of ['preference', 'decision', 'cluster_lesson', 'routing_rule']) category.add(new Option(label(key), key));
    const title = field('input', 'title');
    title.required = true; title.maxLength = 80;
    const content = field('textarea', 'content');
    content.required = true; content.maxLength = 400; content.rows = 3;
    const pin = node('input');
    pin.type = 'checkbox';
    const pinLabel = node('label', '', 'project-actions');
    pinLabel.append(pin, node('span', label('pin')));
    const actions = node('div', '', 'project-actions');
    const save = button('addMemory');
    save.type = 'submit';
    const cancel = button('cancel', resetForm);
    cancel.hidden = true;
    actions.append(pinLabel, save, cancel);
    form.append(actions);
    panel.append(button('refresh', () => void loadMemory()), line, errorLine, list, inherited, form);
    let editing = '';
    let version = 0;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (save.disabled) return;
      if (await write(save, editing, editing ? 'PATCH' : 'POST', {
        scope: scope.value, category: category.value, title: title.value, content: content.value, pinned: pin.checked,
      })) resetForm();
    });
    void loadMemory();

    function field(tag, key) {
      const control = node(tag);
      control.name = key;
      const row = node('label', label(key));
      row.append(control);
      form.append(row);
      return control;
    }

    function resetForm() {
      editing = '';
      form.reset();
      scope.disabled = false;
      save.textContent = label('addMemory');
      cancel.hidden = true;
    }

    function card(item, editable) {
      const row = node('article', '', 'sm-memory-item');
      row.append(node('strong', `${item.pinned ? '★ ' : ''}${item.title}`),
        node('span', editable ? item.scope.slice(5) : 'global', 'sm-memory-category'), node('p', item.content));
      if (editable) {
        const controls = node('div', '', 'sm-memory-actions');
        const edit = button('editMemory', () => {
          editing = item.id;
          scope.value = item.scope;
          scope.disabled = true;
          category.value = item.category;
          title.value = item.title;
          content.value = item.content;
          pin.checked = Boolean(item.pinned);
          save.textContent = label('save');
          cancel.hidden = false;
          title.focus();
        });
        const pinButton = button(item.pinned ? 'unpin' : 'pin', () => void write(pinButton, item.id, 'PATCH', { pinned: !item.pinned }));
        const archive = button('archiveMemory', async () => {
          if (await write(archive, item.id, 'DELETE') && editing === item.id) resetForm();
        });
        controls.append(edit, pinButton, archive);
        row.append(controls);
      }
      return row;
    }

    async function loadMemory() {
      const request = ++version;
      errorLine.textContent = '';
      line.textContent = label('loading');
      try {
        const data = await current.api(path);
        if (version !== request || !panel.isConnected) return;
        line.textContent = `${label('capacity')}: ${data.items.length} / ${data.maxItemsPerRepo}`;
        list.replaceChildren(...(data.items.length ? data.items.map((item) => card(item, true)) : [node('p', label('none'))]));
        inheritedList.replaceChildren(...(data.inherited.length ? data.inherited.map((item) => card(item, false)) : [node('p', label('none'))]));
      } catch (error) {
        if (version !== request) return;
        line.textContent = '';
        errorLine.textContent = error.message;
      }
    }

    async function write(control, id, method, body) {
      control.disabled = true;
      errorLine.textContent = '';
      try {
        await current.api(id ? `${path}/${encodeURIComponent(id)}` : path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
        await loadMemory();
        return true;
      } catch (error) {
        errorLine.textContent = error.message;
        return false;
      } finally { control.disabled = false; }
    }
  }

  for (const [key, open] of [['inbox', openLedger], ['memory', openMemory], ['settings', openEditor]]) {
    controls[key]?.addEventListener('click', () => { if (view?.active) open(view, view.active); });
  }
  window.HubProjects = { section, reset, refreshLedger };
})();

(() => {
  'use strict';

  const copy = {
    projects: ['Projects', '项目'], create: ['New project', '新建项目'], edit: ['Edit project', '编辑项目'],
    overview: ['Project overview', '项目总览'], close: ['Close', '关闭'], refresh: ['Refresh', '刷新'],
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
    openCoordinator: ['Open coordinator', '打开项目助手'], createCoordinator: ['Create coordinator', '创建项目助手'],
    online: ['Online', '在线'], offline: ['Offline', '离线'], busy: ['Busy', '忙碌'],
    active: ['Active', '进行中'], pendingVerification: ['Pending verification', '待验收'],
    waitingOnYou: ['Waiting on you', '等待你处理'], queuedBlocked: ['Blocked', '受阻'],
    completedRecent: ['Completed (7 days)', '近 7 天完成'], orders: ['Work orders', '工单'],
    matchingHosts: ['Matching hosts', '匹配的宿主机'], scopedMemories: ['Repository memories', '仓库记忆'],
    none: ['None', '无'], prReady: ['PR ready', '可创建 PR'], noPr: ['PR unavailable', '无法创建 PR'],
  };
  const label = (key) => copy[key][window.SidebarI18n?.getLanguage() === 'en' ? 0 : 1];
  const endpoint = (id) => `/api/projects${id ? `/${encodeURIComponent(id)}` : ''}`;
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
      const item = node('button', '', 'project-list-item');
      item.type = 'button';
      item.append(node('strong', project.name), node('small',
        `${project.primaryRepo}${project.archived ? ` · ${label('archived')}` : ''}`));
      item.addEventListener('click', () => void openOverview(current, project));
      current.list.append(item);
    }
  }

  async function load(current) {
    current.loaded = true;
    current.error = '';
    current.list.replaceChildren(node('p', label('loading'), 'project-status'));
    try {
      const { projects } = await current.api(endpoint());
      if (view === current) current.projects = projects;
    } catch (error) {
      current.error = error.message;
    }
    if (view === current) renderList(current);
  }

  function section({ member, api, loadSessions, selectSession, toggleSidebar }) {
    if (member?.role !== 'owner') { reset(); return null; }
    if (view?.memberId !== member.memberId) {
      reset();
      const details = node('details', '', 'sidebar-section project-section');
      const dialog = node('dialog', '', 'project-dialog');
      dialog.setAttribute('aria-labelledby', 'project-dialog-title');
      const openSession = async (id) => {
        await loadSessions('', { skipAutoSelect: true });
        await selectSession(id, { expandTree: false });
        toggleSidebar(false);
      };
      const current = { memberId: member.memberId, api, openSession, details, dialog, projects: [] };
      view = current;
      current.list = node('div', '', 'project-list');
      current.add = button('create', () => openEditor(current));
      details.append(node('summary'), current.list, current.add);
      details.addEventListener('toggle', () => {
        if (details.open && !current.loaded) void load(current);
      });
      document.body.append(dialog);
    }
    if (view.language !== window.SidebarI18n?.getLanguage()) {
      view.language = window.SidebarI18n?.getLanguage();
      renderList(view);
    }
    return view.details;
  }

  function show(current, title) {
    const heading = node('h2', title);
    heading.id = 'project-dialog-title';
    const top = node('header', '', 'project-actions project-dialog-header');
    top.append(heading, button('close', () => current.dialog.close()));
    const body = node('div', '', 'project-panel');
    current.dialog.replaceChildren(top, body);
    if (!current.dialog.open) current.dialog.showModal();
    return body;
  }

  function appendList(panel, key, items, render) {
    const group = node('section');
    group.append(node('h3', label(key)));
    if (!items.length) group.append(node('p', label('none'), 'project-status'));
    else {
      const list = node('ul');
      for (const item of items) list.append(node('li', render(item)));
      group.append(list);
    }
    panel.append(group);
  }

  async function openOverview(current, project) {
    const panel = show(current, `${label('overview')} · ${project.name}`);
    const line = status();
    line.textContent = label('loading');
    panel.append(line);
    try {
      const data = await current.api(endpoint(project.projectId));
      if (view !== current || !panel.isConnected || !current.dialog.open) return;
      renderOverview(current, panel, line, data);
    } catch (error) {
      line.textContent = error.message;
      panel.append(button('refresh', () => void openOverview(current, project)));
    }
  }

  function renderOverview(current, panel, line, data) {
    const { project, coordinator, counts } = data;
    const actions = node('div', '', 'project-actions');
    const coordinatorButton = button(coordinator ? 'openCoordinator' : 'createCoordinator', async () => {
      coordinatorButton.disabled = true;
      line.textContent = label('loading');
      try {
        const { sessionId } = coordinator || await current.api(`${endpoint(project.projectId)}/coordinator`,
          { method: 'POST', body: '{}' });
        if (current !== view || !current.dialog.open || !panel.isConnected) return;
        await current.openSession(sessionId);
        current.dialog.close();
      } catch (error) {
        line.textContent = error.message;
      } finally {
        coordinatorButton.disabled = false;
      }
    });
    if (!project.archived || coordinator) actions.append(coordinatorButton);
    actions.append(button('edit', () => openEditor(current, project)), button('refresh', () => void openOverview(current, project)));
    panel.replaceChildren(node('p', [project.primaryRepo, ...project.additionalRepos].join(' · ')));
    if (project.description) panel.append(node('p', project.description));
    if (coordinator) panel.append(node('p',
      `${coordinator.hostDisplayName} · ${label(coordinator.busy ? 'busy' : coordinator.online ? 'online' : 'offline')}`));
    line.textContent = '';
    panel.append(actions, line);
    const metrics = node('dl', '', 'project-counts');
    for (const key of ['active', 'pendingVerification', 'waitingOnYou', 'queuedBlocked', 'completedRecent']) {
      const metric = node('div');
      metric.append(node('dt', label(key)), node('dd', String(counts[key])));
      metrics.append(metric);
    }
    panel.append(metrics);
    const orderLabel = (order) => `${order.title || order.workOrderId} · ${order.verificationStatus || order.status}`;
    appendList(panel, 'waitingOnYou', data.waitingOnYou, orderLabel);
    appendList(panel, 'orders', data.workOrders, orderLabel);
    if (data.recentCompleted.length) appendList(panel, 'completedRecent', data.recentCompleted, orderLabel);
    appendList(panel, 'matchingHosts', data.matchingHosts, (host) => [
      host.displayName, label(host.online ? 'online' : 'offline'), host.pushHealth,
      label(host.canCreatePr ? 'prReady' : 'noPr'), typeof host.memoryPct === 'number' ? `RAM ${host.memoryPct}%` : '',
    ].filter(Boolean).join(' · '));
    appendList(panel, 'scopedMemories', data.scopedMemories.items, (item) => `${item.title}: ${item.content}`);
  }

  function openEditor(current, project) {
    const panel = show(current, label(project ? 'edit' : 'create'));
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
        void load(current);
        if (!current.dialog.open || !panel.isConnected) return;
        if (deleting) current.dialog.close();
        else void openOverview(current, data.project);
      } catch (error) {
        line.textContent = error.message;
      } finally {
        save.disabled = remove.disabled = false;
      }
    }
  }

  window.HubProjects = { section, reset };
})();

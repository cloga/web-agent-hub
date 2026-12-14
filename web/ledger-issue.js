(function (root) {
  'use strict';

  const endpoint = '/api/super-master/work-orders';
  const execution = { completed: '已执行', done: '已执行', blocked: '受阻', running: '执行中', queued: '排队中',
    failed: '失败', error: '失败', stopped: '已停止', cancelled: '已取消', canceled: '已取消', retrying: '重试中',
    timed_out: '超时', offline: '节点离线', partial: '部分完成', preparing: '准备中' };
  const acceptance = { verified: '已验收', rejected: '未通过', escalated: '待人工决策', pending_verification: '待验收',
    verifying: '验收中', preparing: '准备中', pending_delivery: '待交付', reworking: '返工中',
    stopped: '已停止', superseded: '已被接替' };
  const ci = { passed: '通过', failed: '失败', pending: '进行中' };
  const merge = { merged: '已合并', not_merged: '未合并' };
  const deploy = { success: '部署成功', pending: '待部署', queued: '待部署', in_progress: '部署中', inactive: '已停用',
    failure: '部署失败', error: '部署失败', not_observed: '未记录部署' };
  const patrolHealth = { complete: '开放 PR 清单完整', partial: '分页续扫中，本轮判定未知',
    scanning: '扫描中，本轮判定未知', permission: '权限不足或仓库不可读', unknown: '本轮判定未知' };
  const patrolReasons = { rate_limit: 'GitHub 限流', github_unavailable: 'GitHub 暂不可读',
    invalid_response: 'GitHub 响应不完整', inventory_changed: '分页期间清单变动', ledger_unavailable: '台账暂不可读',
    not_current: '暂无当前周期的完整记录' };
  const patrolFindings = {
    p0: 'P0 异常', verify_link: '未见台账关联；请核对，不自动认领', source_unknown: '来源或接管证据未知',
    handoff_missing: '工单已结束，未见交接；请补核交接记录', ci_failed: '观测到 CI 失败；请核对同一提交',
    critic_blocked: '独审阻塞；请核对验收结论', conflict: '存在冲突；请核对合入条件',
    ready_overdue: 'Ready 超过 30 分钟无处置；请核对合入或暂停',
    check_handoff: '失管满 2 小时；请核对交接或真实执行',
    review_continuation: '失管满 24 小时；请评估是否续跑',
    disposition_overdue: '失管满 48 小时；请补继续、冻结及解除条件、替代或授权关闭证据',
    verify_missing: '关联 PR 不在开放清单内；请核对，不推断关闭或合并',
  };
  const label = (labels, value) => Object.hasOwn(labels, value) ? labels[value] : '未知';
  const patrolTime = value => Number.isFinite(value) ? new Date(value).toLocaleString() : '未确认';

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, action) {
    const node = element('button', text, 'btn-ghost-sm');
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function evidenceLink(text, url) {
    if (typeof url !== 'string' || !/^https:\/\/(?:api\.)?github\.com\//.test(url)) return element('span', text);
    const link = element('a', text);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }

  function stage(title, status, source, url, observedAt) {
    const row = element('p', `${title}：${status} · `);
    row.append(evidenceLink(source, url));
    if (observedAt) row.append(` · ${observedAt}`);
    return row;
  }

  function field(text, input) {
    const node = element('label', text);
    node.append(input);
    return node;
  }

  class LedgerIssue {
    constructor({ api, search, panel, setOpen }) {
      Object.assign(this, { api, search, panel, setOpen, epoch: 0, active: false });
      this.query = search.elements[0];
      search.addEventListener('submit', (event) => {
        event.preventDefault();
        this.lookup(this.query.value.trim());
      });
      search.append(button('PR 巡检', () => this.openPatrol()));
    }

    reset() {
      ++this.epoch;
      this.active = false;
      this.refresh = null;
      this.panel.replaceChildren();
      this.panel.classList.add('hidden');
      this.setOpen(false);
    }

    begin(refresh, focus) {
      this.refresh = refresh;
      this.active = true;
      this.setOpen(true);
      this.panel.classList.remove('hidden');
      this.frame();
      const status = element('p', '正在核对…');
      status.setAttribute('role', 'status');
      this.panel.append(status);
      if (focus) this.panel.focus();
      return ++this.epoch;
    }

    frame() {
      this.panel.replaceChildren(button('返回任务看板', () => {
        this.reset();
        this.query.focus();
      }));
    }

    failure(error, write = false) {
      const message = error.status === 404 ? '未找到可访问的工单、Issue 或 PR。'
        : error.status === 409 ? '工单已有其他 Issue，或已达到关联 PR 上限。'
          : error.status === 400 ? '请核对 Issue 和 PR 编号格式。'
            : write ? '未能确认关联已保存，请重试。' : '暂时无法读取 Issue 台账，请重试。';
      const notice = element('p', message, 'error-text');
      notice.setAttribute('role', 'alert');
      return notice;
    }

    async openOrder(order, focus = true) {
      const path = `${endpoint}/${encodeURIComponent(order.roomId)}/${encodeURIComponent(order.workOrderId)}/github-issue`;
      const token = this.begin(() => this.openOrder(order, false), focus);
      try {
        const data = await this.api(path, { timeoutMs: 12000 });
        if (token !== this.epoch) return;
        if (!Object.hasOwn(data || {}, 'link') || data.workOrder?.workOrderId !== order.workOrderId) {
          throw new Error('Invalid Issue link response');
        }
        this.renderOrder(path, data);
      } catch (error) {
        if (token !== this.epoch) return;
        this.frame();
        this.panel.append(this.failure(error));
      }
    }

    async openSource(order, focus = true) {
      const path = `${endpoint}/${encodeURIComponent(order.roomId)}/${encodeURIComponent(order.workOrderId)}/github-issue`;
      const token = this.begin(() => this.openSource(order, false), focus);
      try {
        const data = await this.api(`${path}?view=source`, { timeoutMs: 12000 });
        if (token !== this.epoch) return;
        if (data?.workOrder?.workOrderId !== order.workOrderId) throw new Error('Invalid work order response');
        this.renderSource(data.workOrder);
        this.panel.append(button('查看 Issue 关联', () => this.openOrder(order)));
      } catch (error) {
        if (token !== this.epoch) return;
        this.frame();
        this.panel.append(this.failure(error));
      }
    }

    renderSource(order) {
      this.frame();
      this.panel.append(element('h4', order.title),
        element('p', `工单：${order.workOrderId}${order.roomTitle ? ` · ${order.roomTitle}` : ''}`),
        stage('执行', label(execution, order.execution?.status), '来源工单', '', order.execution?.observedAt),
        stage('验收', label(acceptance, order.acceptance?.status), '工单验收记录', '', order.acceptance?.observedAt));
    }

    renderOrder(path, { repo, link, workOrder: order }) {
      this.renderSource(order);
      if (!repo) {
        this.panel.append(element('p', '此工单没有可用的 GitHub 仓库绑定。'));
        return;
      }
      if (link) {
        const summary = element('p', '已关联：');
        summary.append(evidenceLink(link.issue.key, link.issue.url));
        if (link.prNumbers.length) summary.append(` · ${link.prNumbers.map((number) => `PR #${number}`).join('、')}`);
        this.panel.append(summary, button('反查此 Issue', () => this.lookup(link.issue.key)));
      }
      const form = element('form', '', 'ledger-issue-controls');
      const ref = element('input');
      ref.value = link?.issue.key || `${repo}#`;
      ref.required = true;
      ref.readOnly = Boolean(link);
      ref.maxLength = 170;
      ref.autocapitalize = 'none';
      ref.spellcheck = false;
      const prs = element('input');
      prs.placeholder = '11, 12';
      prs.maxLength = 80;
      const submit = element('button', link ? '添加 PR' : '保存关联', 'btn-ghost-sm');
      submit.type = 'submit';
      form.append(field('Issue 编号', ref), field('关联 PR（可选）', prs), submit);
      this.panel.append(form);
      const feedback = element('div');
      this.panel.append(feedback);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const token = this.epoch;
        const raw = prs.value.trim();
        const issue = ref.value.trim();
        feedback.replaceChildren();
        if (raw && !/^[0-9]+(?:\s*,\s*[0-9]+){0,3}$/.test(raw)) {
          feedback.append(this.failure({ status: 400 }, true));
          return;
        }
        submit.disabled = true;
        try {
          const data = await this.api(path, {
            method: 'PUT', timeoutMs: 12000,
            body: JSON.stringify({ issue, prNumbers: raw ? raw.split(',').map(Number) : [] }),
          });
          if (token !== this.epoch) return;
          if (!data?.link || data.workOrder?.workOrderId !== order.workOrderId) throw new Error('Invalid saved Issue link response');
          this.renderOrder(path, data);
          const saved = element('p', '关联已保存。');
          saved.setAttribute('role', 'status');
          this.panel.append(saved);
        } catch (error) {
          if (token === this.epoch) feedback.append(this.failure(error, true));
        } finally {
          submit.disabled = false;
        }
      });
    }

    async lookup(issue, focus = true, page = 1) {
      this.query.value = issue;
      const token = this.begin(() => this.lookup(issue, false, page), focus);
      try {
        const suffix = page > 1 ? `&prPage=${page}` : '';
        const data = await this.api(`${endpoint}/github-issue?issue=${encodeURIComponent(issue)}${suffix}`, { timeoutMs: 12000 });
        if (token !== this.epoch) return;
        if (!data?.issue || !Array.isArray(data.workOrders) || !Array.isArray(data.pullRequests)) {
          throw new Error('Invalid Issue lookup response');
        }
        this.query.value = data.issue.key;
        this.refresh = () => this.lookup(data.issue.key, false, data.pullRequestPage?.page || 1);
        this.renderLookup(data, page > 1);
      } catch (error) {
        if (token !== this.epoch) return;
        this.frame();
        this.panel.append(this.failure(error));
      }
    }

    renderLookup({ issue, workOrders, pullRequests, pullRequestPage }, focusPrs) {
      this.frame();
      const title = element('h4');
      title.append(evidenceLink(issue.key, issue.url));
      const priority = issue.priority?.status;
      this.panel.append(title,
        element('p', `${label({ closed: 'Issue 已关闭', open: 'Issue 开放中' }, issue.state)} · Issue 状态不代表工单验收`),
        stage('优先级', /^P[0-3]$/.test(priority) ? priority : '未知', 'GitHub Issue 标签', issue.priority?.url),
        element('h4', `来源工单（${workOrders.length}）`));
      for (const order of workOrders) {
        const card = element('article', '', 'ledger-issue-card');
        card.append(element('h4', order.title),
          stage('执行', label(execution, order.execution?.status), '来源工单', '', order.execution?.observedAt),
          stage('验收', label(acceptance, order.acceptance?.status), '工单验收记录', '', order.acceptance?.observedAt));
        if (order.prNumbers.length) card.append(element('p', order.prNumbers.map((number) => `PR #${number}`).join('、')));
        card.append(button('打开来源工单', () => this.openSource(order)));
        this.panel.append(card);
      }
      const prTitle = element('h4', `PR 与部署记录（${pullRequestPage?.total ?? pullRequests.length}）`);
      prTitle.tabIndex = -1;
      this.panel.append(prTitle);
      if (pullRequestPage?.pages > 1) {
        const { page, pages } = pullRequestPage;
        const nav = element('div', '', 'ledger-issue-controls');
        const prev = button('上一页 PR', () => this.lookup(issue.key, false, page - 1));
        const next = button('下一页 PR', () => this.lookup(issue.key, false, page + 1));
        prev.disabled = page === 1;
        next.disabled = page === pages;
        nav.append(prev, element('span', `${page} / ${pages}`), next);
        this.panel.append(nav);
      }
      for (const pr of pullRequests.length ? pullRequests : [{}]) {
        const card = element('article', '', 'ledger-issue-card');
        const heading = element('h4');
        heading.append(evidenceLink(pr.number ? `PR #${pr.number}` : '无已关联 PR', pr.url));
        card.append(heading, stage('CI', label(ci, pr.ci?.status), 'GitHub 已观测检查', pr.ci?.url),
          stage('合并', label(merge, pr.merge?.status), 'GitHub PR', pr.merge?.url, pr.merge?.observedAt));
        if (pr.deployments?.status !== 'recorded') {
          card.append(stage('部署', label(deploy, pr.deployments?.status), 'GitHub Deployments', pr.deployments?.url));
        }
        for (const record of pr.deployments?.records || []) {
          const target = record.environment ? `部署 · ${record.environment}` : '部署';
          card.append(stage(target, label(deploy, record.status), `GitHub 部署 #${record.id}`, record.url, record.observedAt));
        }
        this.panel.append(card);
      }
      if (focusPrs) prTitle.focus();
    }

    async openPatrol(repo = '', page = 1, focus = true) {
      const token = this.begin(() => this.openPatrol(repo, page, false), focus);
      try {
        const query = repo ? `?repo=${encodeURIComponent(repo)}&page=${page}` : '';
        const data = await this.api(`${endpoint}/pr-governance${query}`, { timeoutMs: 12000 });
        if (token !== this.epoch) return;
        this.frame();
        this.panel.append(element('h4', repo ? `PR 巡检 · ${repo}` : 'PR 巡检'));
        if (!repo) {
          if (!Array.isArray(data?.repositories)) throw new Error('Invalid repository list');
          if (!data.repositories.length) this.panel.append(element('p', '没有当前绑定的项目仓库。'));
          for (const repository of data.repositories) this.panel.append(button(repository, () => this.openPatrol(repository)));
          return;
        }
        if (data?.repo !== repo || !data.health || !Array.isArray(data.pulls)) throw new Error('Invalid patrol snapshot');
        const { health, pulls } = data;
        this.panel.append(button('返回仓库', () => this.openPatrol()), button('刷新记录', () => this.openPatrol(repo, data.page)),
          element('p', label(patrolHealth, health.status)),
          element('p', `最近尝试：${patrolTime(health.lastAttemptAt)} · 最近完整：${patrolTime(health.lastCompleteAt)}`),
          element('p', `预计复查：${patrolTime(health.nextCheckAt)}`));
        if (Object.hasOwn(patrolReasons, health.reason)) this.panel.append(element('p', patrolReasons[health.reason]));
        if (data.openTotal !== undefined) this.panel.append(element('p', `开放 PR：${data.openTotal}（含 Draft）`));
        for (const pr of pulls) {
          const card = element('article', '', 'ledger-issue-card');
          const heading = element('h4');
          heading.append(evidenceLink(`PR #${pr.number}${pr.draft ? ' · Draft' : ''}`, `https://github.com/${repo}/pull/${pr.number}`));
          card.append(heading);
          if (pr.state === 'active') card.append(element('p', '台账有同工单、同会话的近期送达证据'));
          if (pr.replacement) card.append(stage('已替代', '台账有双向接续关联', `PR #${pr.replacement}`,
            `https://github.com/${repo}/pull/${pr.replacement}`));
          for (const issue of pr.issues || []) card.append(button(`台账证据 #${issue}`, () => this.lookup(`${repo}#${issue}`)));
          if (pr.sha) card.append(stage('同提交 CI', label({ observed_pass: '观测通过（不等于可合入）', failed: '失败' }, pr.ci),
            pr.sha.slice(0, 7), `https://github.com/${repo}/commit/${pr.sha}/checks`));
          if (pr.gateStatus === 'unknown') card.append(element('p', '完整 Ready 门禁证据未知'));
          if (pr.lostSince != null) card.append(element('p', `台账未见有效接管，自 ${patrolTime(pr.lostSince)} 起`));
          for (const finding of pr.flags) card.append(element('p', label(patrolFindings, finding)));
          this.panel.append(card);
        }
        if (data.page > 1) this.panel.append(button('上一页', () => this.openPatrol(repo, data.page - 1)));
        if (data.hasNext) this.panel.append(button('下一页', () => this.openPatrol(repo, data.page + 1)));
      } catch (error) {
        if (token !== this.epoch) return;
        this.frame();
        this.panel.append(element('p', error.status === 403 ? 'PR 巡检仅向台账管理员开放。' : '暂时无法读取 PR 巡检记录。',
          'error-text'));
      }
    }
  }

  root.LedgerIssue = LedgerIssue;
})(window);

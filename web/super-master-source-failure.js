(() => {
  const guidance = new Map([
    ['mcp_auth_unverified', '宿主报告认证异常，但尚无法确认需要登录。'],
    ['mcp_disabled_unverified', '宿主报告服务不可用，但尚无法确认已禁用。'],
    ['mcp_connecting', '核查时服务正在连接，尚未确认恢复。'],
    ['mcp_inventory_unknown', '宿主未报告该服务的状态；无法确认是否已配置。'],
    ['readonly_unsupported', '核查时该宿主不具备可用的只读隔离能力。'],
    ['workspace_unavailable', '无法确认目标宿主有唯一且已授权的匹配工作区。'],
    ['offline', '核查时目标宿主离线；请等待该宿主重新在线。'],
    ['forbidden', '核查时没有访问此来源的权限；本卡不会申请或扩大权限。'],
    ['timeout', '查询超时，尚无法确认宿主已停止执行。'],
  ]);
  const ignored = new Set();

  function render(run, source) {
    if (!run.requiredMcp || source.status === 'ok' || source.status === 'pending') return null;

    const root = document.createElement('div');
    root.className = 'sm-source-diagnosis';
    const service = document.createElement('div');
    service.textContent = `所需服务：${run.requiredMcp}`;
    root.appendChild(service);

    const reason = document.createElement('div');
    const legacy = ['offline', 'forbidden', 'timeout'].includes(source.status) ? source.status : '';
    reason.textContent = guidance.get(source.failureReason || legacy) || '回执未记录可核验的故障类型，无法确认可用的恢复方式。';
    root.appendChild(reason);

    const next = document.createElement('div');
    next.textContent = '此回执无法安全发起管理或重试；不会改动宿主或重新发送消息。';
    root.appendChild(next);
    if (!run.runId || !source.hostId || !source.checkedAt) return root;

    // Dismiss only this exact historical hint, not a newer receipt for the same host.
    const key = JSON.stringify([run.runId, source.hostId, source.checkedAt, source.status, source.failureReason]);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sm-jump-btn';
    const update = () => {
      const dismissed = ignored.has(key);
      next.hidden = dismissed;
      button.textContent = dismissed ? '显示处理提示' : '忽略处理提示';
      button.setAttribute('aria-expanded', String(!dismissed));
    };
    button.addEventListener('click', () => {
      if (!ignored.delete(key)) {
        if (ignored.size >= 100) ignored.delete(ignored.values().next().value);
        ignored.add(key);
      }
      update();
    });
    update();
    root.appendChild(button);
    return root;
  }

  window.superMasterSourceFailure = { render };
})();

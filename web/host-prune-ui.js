// Non-intrusive host local session cleanup UI (Dry-run preview + one-click cleanup).
// Strict CSP: zero innerHTML, zero inline style attributes.

(function () {
  const POLL_INTERVAL_MS = 1200;
  const MAX_POLL_ATTEMPTS = 120;

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }

  function formatCount(n) {
    return Number(n || 0).toLocaleString();
  }

  function formatPruneSummary(res) {
    if (!res || res.supported === false) {
      return '该宿主机当前适配器不支持本地会话清理。';
    }
    if (res.dryRun) {
      if (res.candidateCount === 0) {
        return `扫描完成：共 ${formatCount(res.totalCount)} 个本地目录，暂无可清理项（已豁免 ${formatCount(res.exemptCount)} 个活跃/收藏/近期会话）。`;
      }
      const batchNote = res.truncated ? `（单次最多删 ${formatCount(res.batchLimit)} 个，可连续点击继续）` : '';
      return `扫描完成：共 ${formatCount(res.totalCount)} 个本地目录，可清理 ${formatCount(res.candidateCount)} 个（空壳 ${formatCount(res.emptyCount)} 个 + >${res.maxAgeDays} 天 ${formatCount(res.staleCount)} 个），预计释放 ${formatBytes(res.reclaimableBytes)}，已豁免 ${formatCount(res.exemptCount)} 个${batchNote}。`;
    }
    const remNote = res.remainingCandidates > 0
      ? `，剩余 ${formatCount(res.remainingCandidates)} 个可继续点击清理`
      : '，可清理项已全部清空';
    const failNote = res.failedCount > 0 ? `（${formatCount(res.failedCount)} 个删除失败）` : '';
    return `清理完成：已删除 ${formatCount(res.deletedCount)} 个目录，释放 ${formatBytes(res.freedBytes)}，当前剩余 ${formatCount(res.remainingTotalCount)} 个${remNote}${failNote}。`;
  }

  async function runPruneOperation(api, hostId, dryRun) {
    const start = await api(`/api/hosts/${encodeURIComponent(hostId)}/prune-sessions`, {
      method: 'POST',
      body: JSON.stringify({ dryRun }),
    });
    const opId = start?.operation?.operationId;
    if (!opId) throw new Error('宿主机清理任务创建失败。');

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
      const poll = await api(`/api/hosts/${encodeURIComponent(hostId)}/prune-sessions/${encodeURIComponent(opId)}`);
      const op = poll?.operation;
      if (!op) continue;
      if (op.status === 'succeeded') return op.result;
      if (op.status === 'failed' || op.status === 'timed_out') {
        throw new Error(op.message || op.error || '清理任务执行失败或超时。');
      }
    }
    throw new Error('等待宿主机响应超时，请稍后重试。');
  }

  function createHostPruneDetails(agent, { api, onPruned }) {
    if (!agent || !agent.supportsSessionPrune) return null;
    const hostId = agent.agentId || agent.hostId;
    if (!hostId) return null;

    const details = document.createElement('details');
    details.className = 'ws-acl-details host-prune-details';

    const summary = document.createElement('summary');
    const updateSummary = (count) => {
      summary.textContent = Number.isInteger(count) && count >= 0
        ? `本地会话清理（当前 ${formatCount(count)} 个目录）`
        : '本地会话清理';
    };
    updateSummary(agent.localSessionCount);
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'host-prune-body';

    const hint = document.createElement('p');
    hint.className = 'settings-hint host-prune-hint';
    hint.textContent = '统一清理 >7 天空壳目录（<4KB 且无消息）与 >30 天非活跃会话（Web 与 App 共享目录，自动豁免活跃锁文件与 Hub 收藏）。';
    body.appendChild(hint);

    const actions = document.createElement('div');
    actions.className = 'host-prune-actions';

    const scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'btn-secondary btn-sm';
    scanBtn.textContent = '扫描预览';
    scanBtn.disabled = !agent.online;

    const cleanBtn = document.createElement('button');
    cleanBtn.type = 'button';
    cleanBtn.className = 'btn-danger btn-sm hidden';
    cleanBtn.textContent = '确认清理';
    cleanBtn.disabled = true;

    actions.appendChild(scanBtn);
    actions.appendChild(cleanBtn);
    body.appendChild(actions);

    const statusEl = document.createElement('p');
    statusEl.className = 'settings-hint host-prune-status';
    statusEl.setAttribute('role', 'status');
    statusEl.setAttribute('aria-live', 'polite');
    statusEl.textContent = agent.online ? '' : '宿主机离线，上线后可扫描清理。';
    body.appendChild(statusEl);

    let busy = false;
    const setBusy = (flag, text) => {
      busy = flag;
      scanBtn.disabled = flag || !agent.online;
      cleanBtn.disabled = flag || !agent.online;
      if (text !== undefined) statusEl.textContent = text;
    };

    scanBtn.addEventListener('click', async () => {
      if (busy || !agent.online) return;
      setBusy(true, '正在宿主机扫描本地会话目录，请稍候…');
      cleanBtn.classList.add('hidden');
      try {
        const res = await runPruneOperation(api, hostId, true);
        if (Number.isInteger(res?.totalCount)) updateSummary(res.totalCount);
        statusEl.textContent = formatPruneSummary(res);
        if (res && res.candidateCount > 0) {
          cleanBtn.classList.remove('hidden');
          cleanBtn.textContent = res.truncated
            ? `确认清理（本批 ${formatCount(res.batchLimit)} 个）`
            : `确认清理（${formatCount(res.candidateCount)} 个）`;
        }
      } catch (err) {
        statusEl.textContent = `扫描失败：${err.message || err}`;
      } finally {
        setBusy(false);
      }
    });

    cleanBtn.addEventListener('click', async () => {
      if (busy || !agent.online) return;
      setBusy(true, '正在清理旧会话目录（已豁免活跃与收藏）…');
      try {
        const res = await runPruneOperation(api, hostId, false);
        if (Number.isInteger(res?.remainingTotalCount)) updateSummary(res.remainingTotalCount);
        statusEl.textContent = formatPruneSummary(res);
        if (res && res.remainingCandidates > 0) {
          cleanBtn.classList.remove('hidden');
          cleanBtn.textContent = `继续清理（剩余 ${formatCount(res.remainingCandidates)} 个）`;
        } else {
          cleanBtn.classList.add('hidden');
        }
        if (typeof onPruned === 'function') onPruned(res);
      } catch (err) {
        statusEl.textContent = `清理失败：${err.message || err}`;
      } finally {
        setBusy(false);
      }
    });

    details.appendChild(body);
    return details;
  }

  window.HubHostPruneUI = {
    formatBytes,
    formatPruneSummary,
    createHostPruneDetails,
  };
})();

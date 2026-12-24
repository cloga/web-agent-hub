(() => {
  'use strict';

  function createWorkOrderDetail(deps) {
    const {
      state,
      els,
      branding,
      selectSession,
      findRoomWorkOrder,
      renderWorkOrdersList,
      jumpToWorkOrderSource,
      formatWorkOrderStatusText,
      formatExecutionModeLabel,
      formatWoTime,
      formatAppendStatusText,
      stopWorkOrderItem,
      retryWorkOrderNodes,
      appendWorkOrderItem,
    } = deps;

    function renderWorkOrderDetail(roomId, workOrderId) {
      if (!els.workordersListPane || !els.workordersDetailPane || !els.workordersDetailBody) return;
      const wo = findRoomWorkOrder(roomId, workOrderId);
      if (!wo) {
        state.activeWorkOrderId = '';
        renderWorkOrdersList(roomId);
        return;
      }

      els.workordersListPane.classList.add('hidden');
      els.workordersDetailPane.classList.remove('hidden');
      els.workordersDetailBody.textContent = '';

      if (els.workordersJumpSourceBtn) {
        const hasSource = Boolean(wo.sourceMessageId || wo.sourceTurnId);
        els.workordersJumpSourceBtn.classList.toggle('hidden', !hasSource);
        els.workordersJumpSourceBtn.onclick = () => jumpToWorkOrderSource(wo);
      }

      const snap = wo.configSnapshot || {};

      // 1. Header & frozen config snapshot
      const headSec = document.createElement('div');
      headSec.className = 'wo-detail-section';
      const headRow = document.createElement('div');
      headRow.className = 'wo-detail-head';
      const h3 = document.createElement('h3');
      h3.className = 'wo-detail-title';
      h3.textContent = wo.title || '派单任务';
      const stPill = document.createElement('span');
      stPill.className = `wo-status-pill is-${wo.status || 'running'}`;
      stPill.textContent = formatWorkOrderStatusText(wo.status);
      headRow.appendChild(h3);
      headRow.appendChild(stPill);
      headSec.appendChild(headRow);

      const topTargetIds = Array.isArray(wo.targetHostIds) ? wo.targetHostIds : Object.keys(wo.nodes || {});
      const isSingleTarget = topTargetIds.length === 1;
      const singleHid = isSingleTarget ? topTargetIds[0] : '';
      const singleNode = isSingleTarget && wo.nodes ? wo.nodes[singleHid] : null;
      const isNodeRetryable = (n) => Boolean(n && (n.status === 'failed' || n.status === 'blocked' || n.status === 'timed_out' || n.status === 'offline'));

      const jumpableNodes = topTargetIds
        .map((hid) => (wo.nodes && wo.nodes[hid] ? { hid, node: wo.nodes[hid] } : null))
        .filter((entry) => entry && entry.node.execSessionId);

      const appendsList = Array.isArray(wo.appends) ? wo.appends : [];
      const hasActiveExecution = wo.status === 'running'
        || appendsList.some((a) => a && (a.status === 'queued' || a.status === 'running'));

      if (isSingleTarget && singleNode) {
        if (singleNode.execSessionId || isNodeRetryable(singleNode) || hasActiveExecution) {
          const quickJumpRow = document.createElement('div');
          quickJumpRow.className = 'wo-quick-jump-row';
          if (singleNode.execSessionId) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-primary wo-quick-jump-btn';
            btn.textContent = '打开执行会话 ↗';
            btn.addEventListener('click', () => {
              selectSession(singleNode.execSessionId).catch((err) => {
                alert(`无法打开执行会话：${(err && err.message) || err}`);
              });
            });
            quickJumpRow.appendChild(btn);
          }
          if (hasActiveExecution) {
            const stopBtn = document.createElement('button');
            stopBtn.type = 'button';
            stopBtn.className = 'btn-danger-outline wo-quick-jump-btn';
            stopBtn.textContent = '停止';
            stopBtn.addEventListener('click', async () => {
              stopBtn.disabled = true;
              try {
                await stopWorkOrderItem(roomId, wo.workOrderId);
              } catch (err) {
                alert(`停止失败：${(err && err.message) || err}`);
                stopBtn.disabled = false;
              }
            });
            quickJumpRow.appendChild(stopBtn);
          }
          if (isNodeRetryable(singleNode)) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = singleNode.execSessionId ? 'btn-secondary wo-quick-jump-btn' : 'btn-primary wo-quick-jump-btn';
            retryBtn.textContent = '重试';
            retryBtn.addEventListener('click', async () => {
              retryBtn.disabled = true;
              try {
                await retryWorkOrderNodes(roomId, wo.workOrderId, [singleHid]);
              } catch (err) {
                alert(`重试失败：${(err && err.message) || err}`);
                retryBtn.disabled = false;
              }
            });
            quickJumpRow.appendChild(retryBtn);
          }
          headSec.appendChild(quickJumpRow);
        }
      } else if (jumpableNodes.length > 0) {
        const quickJumpRow = document.createElement('div');
        quickJumpRow.className = 'wo-quick-jump-row';
        for (const { hid, node } of jumpableNodes) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-primary wo-quick-jump-btn';
          btn.textContent = jumpableNodes.length === 1
            ? '打开执行会话 ↗'
            : `打开「${node.displayName || hid}」执行会话 ↗`;
          btn.addEventListener('click', () => {
            selectSession(node.execSessionId).catch((err) => {
              alert(`无法打开执行会话：${(err && err.message) || err}`);
            });
          });
          quickJumpRow.appendChild(btn);
        }
        headSec.appendChild(quickJumpRow);
      }

      const grid = document.createElement('div');
      grid.className = 'wo-snapshot-grid';
      const addSnapItem = (label, val, role) => {
        const item = document.createElement('div');
        item.className = 'wo-snapshot-item';
        const l = document.createElement('span');
        l.className = 'wo-snapshot-label';
        if (role) branding.setDisplayRole(l, role);
        else l.textContent = label;
        const v = document.createElement('span');
        v.className = 'wo-snapshot-val';
        v.textContent = val;
        item.appendChild(l);
        item.appendChild(v);
        grid.appendChild(item);
      };
      if (isSingleTarget && singleNode) {
        addSnapItem('', singleNode.displayName || singleHid, 'builder');
      }
      if (wo.verifierHostId || wo.verifierHostName) {
        addSnapItem('', wo.verifierHostName || wo.verifierHostId, 'reviewer');
      }
      addSnapItem('执行模式（已冻结）', formatExecutionModeLabel(snap.executionMode) || '允许修改');
      if (snap.projectRepo && snap.projectRepo.repo) {
        const refText = snap.baselineRef ? ` @ ${snap.baselineRef}` : '';
        addSnapItem('项目仓库 / 分支', `${snap.projectRepo.repo}${refText}`);
      }
      if (snap.baselineCommit) {
        addSnapItem('基准 Commit', snap.baselineCommit.slice(0, 12));
      }
      addSnapItem('发起人 / 冻结时间', `${wo.createdByName || '成员'} · ${formatWoTime(snap.frozenAt || wo.createdAt)}`);
      headSec.appendChild(grid);

      const promptPre = document.createElement('pre');
      promptPre.className = 'wo-prompt-pre';
      promptPre.textContent = wo.prompt || '';
      headSec.appendChild(promptPre);
      els.workordersDetailBody.appendChild(headSec);

      // 2. Partial retry banner (legacy multi-node work orders only)
      const targetIds = topTargetIds;
      const retryableIds = targetIds.filter((hid) => isNodeRetryable(wo.nodes && wo.nodes[hid]));
      if (!isSingleTarget && retryableIds.length > 0) {
        const bar = document.createElement('div');
        bar.className = 'wo-retry-bar';
        const msg = document.createElement('span');
        msg.textContent = `有 ${retryableIds.length} 个节点未成功完成，可仅重试失败节点（已完成结果将被完整保留）。`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-primary';
        btn.textContent = `重试失败节点 (${retryableIds.length})`;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await retryWorkOrderNodes(roomId, wo.workOrderId, retryableIds);
          } catch (err) {
            alert(`重试失败：${(err && err.message) || err}`);
            btn.disabled = false;
          }
        });
        bar.appendChild(msg);
        bar.appendChild(btn);
        els.workordersDetailBody.appendChild(bar);
      }

      // 3. Per-node execution receipts
      const nodesSec = document.createElement('div');
      nodesSec.className = 'wo-detail-section';
      const nodesTitle = document.createElement('strong');
      nodesTitle.textContent = isSingleTarget ? '执行回执' : `节点执行回执（${targetIds.length} 个节点）`;
      nodesSec.appendChild(nodesTitle);

      for (const hid of targetIds) {
        const node = wo.nodes && wo.nodes[hid];
        if (!node) continue;
        const snapNode = (snap.nodes && snap.nodes[hid]) || {};
        const card = document.createElement('div');
        card.className = 'wo-node-card';

        const head = document.createElement('div');
        head.className = 'wo-node-card-head';
        const nameWrap = document.createElement('div');
        nameWrap.className = 'wo-node-card-name';
        const nameTxt = document.createElement('span');
        nameTxt.textContent = node.displayName || hid;
        nameWrap.appendChild(nameTxt);
        if (node.adapterType) {
          const adp = document.createElement('span');
          adp.className = 'wo-pill';
          adp.textContent = String(node.adapterType).toUpperCase();
          nameWrap.appendChild(adp);
        }
        if (Number(node.attempt || 0) > 1) {
          const att = document.createElement('span');
          att.className = 'wo-pill';
          att.textContent = `第 ${node.attempt} 次尝试`;
          nameWrap.appendChild(att);
        }
        const headRight = document.createElement('div');
        headRight.className = 'wo-node-card-head-right';
        if (!isSingleTarget && node.execSessionId) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-ghost-sm';
          openBtn.textContent = '打开执行会话 ↗';
          openBtn.addEventListener('click', () => {
            selectSession(node.execSessionId).catch((err) => {
              alert(`无法打开执行会话：${(err && err.message) || err}`);
            });
          });
          headRight.appendChild(openBtn);
        }
        if (!isSingleTarget && isNodeRetryable(node)) {
          const retryOneBtn = document.createElement('button');
          retryOneBtn.type = 'button';
          retryOneBtn.className = 'btn-secondary';
          retryOneBtn.textContent = '重试此节点';
          retryOneBtn.addEventListener('click', async () => {
            retryOneBtn.disabled = true;
            try {
              await retryWorkOrderNodes(roomId, wo.workOrderId, [hid]);
            } catch (err) {
              alert(`重试失败：${(err && err.message) || err}`);
              retryOneBtn.disabled = false;
            }
          });
          headRight.appendChild(retryOneBtn);
        }
        const nStatus = document.createElement('span');
        nStatus.className = `wo-status-pill is-${node.status || 'pending'}`;
        nStatus.textContent = formatWorkOrderStatusText(node.status);
        headRight.appendChild(nStatus);
        head.appendChild(nameWrap);
        head.appendChild(headRight);
        card.appendChild(head);

        const metaParts = [];
        if (node.effectiveModel || snapNode.model) {
          metaParts.push(`模型：${node.effectiveModel || snapNode.model}`);
        }
        if (snapNode.workspacePath || snapNode.workspaceTitle) {
          metaParts.push(`工作区：${snapNode.workspacePath || snapNode.workspaceTitle}`);
        }
        if (metaParts.length > 0) {
          const metaEl = document.createElement('div');
          metaEl.className = 'wo-node-card-meta';
          metaEl.textContent = metaParts.join(' · ');
          card.appendChild(metaEl);
        }

        if (node.error) {
          const errEl = document.createElement('div');
          errEl.className = 'wo-node-error';
          errEl.textContent = `失败原因：${node.error}`;
          card.appendChild(errEl);
        }

        if (node.resultPreview) {
          const resEl = document.createElement('div');
          resEl.className = 'wo-node-result';
          resEl.textContent = node.resultPreview;
          card.appendChild(resEl);
        }

        nodesSec.appendChild(card);
      }
      els.workordersDetailBody.appendChild(nodesSec);

      // 4. Appends history & lightweight manual append entry
      const canManualAppend = Boolean(
        isSingleTarget
        && singleNode
        && singleNode.execSessionId
        && (singleNode.status === 'running' || singleNode.status === 'completed' || wo.status === 'running' || wo.status === 'completed'),
      );
      if (appendsList.length > 0 || canManualAppend) {
        const appendSec = document.createElement('div');
        appendSec.className = 'wo-detail-section wo-appends-section';
        const appendTitle = document.createElement('strong');
        appendTitle.textContent = appendsList.length > 0
          ? `追加需求记录（${appendsList.length} 条）`
          : '追加需求';
        appendSec.appendChild(appendTitle);

        for (let i = 0; i < appendsList.length; i += 1) {
          const item = appendsList[i];
          if (!item) continue;
          const aCard = document.createElement('div');
          aCard.className = 'wo-append-card';

          const aHead = document.createElement('div');
          aHead.className = 'wo-append-card-head';
          const aLabel = document.createElement('span');
          aLabel.className = 'wo-append-card-label';
          aLabel.textContent = `追加 #${i + 1} · ${formatWoTime(item.createdAt)}`;
          const aStatus = document.createElement('span');
          aStatus.className = `wo-status-pill is-${item.status || 'queued'}`;
          aStatus.textContent = formatAppendStatusText(item.status);
          aHead.appendChild(aLabel);
          aHead.appendChild(aStatus);
          aCard.appendChild(aHead);

          const aContent = document.createElement('div');
          aContent.className = 'wo-append-content';
          aContent.textContent = item.content || '';
          aCard.appendChild(aContent);

          if (item.error) {
            const aErr = document.createElement('div');
            aErr.className = 'wo-node-error';
            aErr.textContent = `状态说明：${item.error}`;
            aCard.appendChild(aErr);
          }
          if (item.resultPreview) {
            const aRes = document.createElement('div');
            aRes.className = 'wo-node-result';
            aRes.textContent = item.resultPreview;
            aCard.appendChild(aRes);
          }
          appendSec.appendChild(aCard);
        }

        if (canManualAppend) {
          const form = document.createElement('div');
          form.className = 'wo-append-form';
          const textarea = document.createElement('textarea');
          textarea.className = 'wo-append-textarea';
          textarea.rows = 2;
          textarea.placeholder = hasActiveExecution
            ? '输入要追加的需求（当前运行中，将自动排队执行，不打断当前进度）…'
            : '输入要追加的需求（将续跑原执行会话并保留历史摘要）…';
          const actions = document.createElement('div');
          actions.className = 'wo-append-actions';
          const errHint = document.createElement('span');
          errHint.className = 'wo-append-error hidden';
          const submitBtn = document.createElement('button');
          submitBtn.type = 'button';
          submitBtn.className = 'btn-secondary wo-quick-jump-btn';
          submitBtn.textContent = hasActiveExecution ? '排队追加需求' : '追加并续跑';
          submitBtn.addEventListener('click', async () => {
            const text = String(textarea.value || '').trim();
            if (!text) return;
            errHint.classList.add('hidden');
            submitBtn.disabled = true;
            try {
              await appendWorkOrderItem(roomId, wo.workOrderId, text);
              textarea.value = '';
            } catch (err) {
              errHint.textContent = `追加失败：${(err && err.message) || err}`;
              errHint.classList.remove('hidden');
              submitBtn.disabled = false;
            }
          });
          actions.appendChild(errHint);
          actions.appendChild(submitBtn);
          form.appendChild(textarea);
          form.appendChild(actions);
          appendSec.appendChild(form);
        }

        els.workordersDetailBody.appendChild(appendSec);
      }
    }

    return { renderWorkOrderDetail };
  }

  window.HubWorkOrderDetail = {
    create: createWorkOrderDetail,
  };
})();

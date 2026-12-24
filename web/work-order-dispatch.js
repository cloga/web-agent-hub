(() => {
  'use strict';

  function extractDispatchTaskSummary(rawText, maxLen = 18) {
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    for (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line) continue;
      if (/^请按以下方案\/共识落地实现/.test(line)) continue;
      if (/^[-*_`#>|:\s]{3,}$/.test(line)) continue;
      line = line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^(?:[-*+]|\d+[.)、])\s+/, '')
        .replace(/\*\*|__|~~|`/g, '')
        .replace(/^(?:结论|总结|建议落地|建议|方案|共识|核心目标|任务|需求)[：:]\s*/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (line.length < 2) continue;
      return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
    }
    return '';
  }

  function buildDispatchSessionTitle(rawText, sourceTitle) {
    const taskPart = extractDispatchTaskSummary(rawText, 18);
    const src = String(sourceTitle || '').trim().slice(0, 20);
    if (taskPart && src) return `${taskPart}-${src}`.slice(0, 60);
    if (taskPart) return taskPart.slice(0, 60);
    if (src) return `任务-${src}`.slice(0, 60);
    return '派单任务';
  }

  function createWorkOrderDispatch(deps) {
    const {
      state,
      els,
      api,
      isRoomSession,
      matchHostProjectWorkspace,
      hostTooltip,
      upsertRoomWorkOrder,
      loadMessages,
      openWorkOrderDetail,
      renderSessions,
      selectSession,
      updateModelSelectLabel,
      dispatchTurn,
    } = deps;

    let pendingDispatchContext = null;

    function updateDispatchModeHint(mode) {
      if (!els.dispatchModeHint) return;
      if (mode === 'readonly') {
        els.dispatchModeHint.textContent = '只读分析：仅允许阅读代码、运行只读检查与给出方案，不修改文件或推送提交。';
      } else if (mode === 'autopilot') {
        els.dispatchModeHint.textContent = 'Autopilot：在宿主机已有权限边界内自动执行修改与验证，不突破宿主机工作区校验。';
      } else {
        els.dispatchModeHint.textContent = '允许修改（改前确认）：写文件或执行变更命令前在执行会话中发起审批，安全可控。';
      }
    }

    function closeDispatchModal() {
      pendingDispatchContext = null;
      if (els.dispatchModal) els.dispatchModal.classList.add('hidden');
      if (els.dispatchModalError) els.dispatchModalError.classList.add('hidden');
    }

    function openDispatchModal({ message, sourceSession }) {
      if (!els.dispatchModal || !els.dispatchTargetsList || !sourceSession) return;
      const isFromRoom = isRoomSession(sourceSession);

      const participants = isFromRoom && Array.isArray(sourceSession.participants)
        ? sourceSession.participants
        : (sourceSession.hostId ? [sourceSession.hostId] : []);
      const participantSet = new Set(participants);
      const candidateHosts = [];
      for (const hid of participants) {
        const h = state.hosts.find((item) => item && item.hostId === hid);
        candidateHosts.push(h || { hostId: hid, displayName: hid, online: false, adapterType: 'dsh' });
      }
      for (const h of state.hosts) {
        if (h && h.online && !participantSet.has(h.hostId)) {
          candidateHosts.push(h);
        }
      }

      const repo = (sourceSession.projectRepo && sourceSession.projectRepo.repo) ? sourceSession.projectRepo : null;
      const repoName = repo && repo.repo ? String(repo.repo).trim() : '';

      // Sort candidate hosts: when projectRepo is bound, online + workspace-matched nodes float to top
      const hostMatchMap = new Map();
      for (const h of candidateHosts) {
        hostMatchMap.set(h.hostId, repoName ? matchHostProjectWorkspace(h, repoName) : null);
      }
      if (repoName) {
        candidateHosts.sort((a, b) => {
          const aReady = a.online && hostMatchMap.get(a.hostId) ? 2 : (a.online ? 1 : 0);
          const bReady = b.online && hostMatchMap.get(b.hostId) ? 2 : (b.online ? 1 : 0);
          if (aReady !== bReady) return bReady - aReady;
          const aIn = participantSet.has(a.hostId) ? 1 : 0;
          const bIn = participantSet.has(b.hostId) ? 1 : 0;
          return bIn - aIn;
        });
      }

      const matchedOnlineHosts = repoName
        ? candidateHosts.filter((h) => h.online && hostMatchMap.get(h.hostId))
        : [];
      const preferredHostId = (message && message.senderId) || (!isFromRoom ? sourceSession.hostId : '') || '';
      const preferredCandidate = repoName
        ? matchedOnlineHosts.find((h) => h.hostId === preferredHostId)
        : candidateHosts.find((h) => h.hostId === preferredHostId && h.online);
      const firstMatchedOnline = matchedOnlineHosts[0] || null;
      const firstOnline = candidateHosts.find((h) => h.online);
      const preselectedHostId = (preferredCandidate && preferredCandidate.hostId)
        || (firstMatchedOnline && firstMatchedOnline.hostId)
        || (firstOnline && firstOnline.hostId)
        || (candidateHosts[0] && candidateHosts[0].hostId)
        || '';

      const rawContent = String((message && message.content) || '').trim();
      const sourceSnippet = rawContent.replace(/\s+/g, ' ').slice(0, 140);
      let inferredCommit = '';
      let sourceGitRepo = repoName;
      if (!sourceGitRepo && !isFromRoom && sourceSession.hostId && sourceSession.workspaceId) {
        const srcHost = state.hosts.find((h) => h && h.hostId === sourceSession.hostId);
        const srcTree = (srcHost && Array.isArray(srcHost.workspaceTree)) ? srcHost.workspaceTree : [];
        const srcWs = srcTree.find((w) => w && w.workspaceId === sourceSession.workspaceId);
        if (srcWs && srcWs.git && srcWs.git.repo) {
          sourceGitRepo = String(srcWs.git.repo);
        }
      }
      if (repoName) {
        for (const h of candidateHosts) {
          const matched = hostMatchMap.get(h.hostId);
          if (matched && matched.git && matched.git.commit) {
            inferredCommit = matched.git.commit;
            break;
          }
        }
      }

      pendingDispatchContext = {
        sourceSession,
        isFromRoom,
        sourceMessageId: (message && message.messageId) || '',
        sourceTurnId: (message && (message.turnId || message.replyToTurnId)) || '',
        sourceSnippet,
        baselineRef: (repo && repo.ref) || '',
        baselineCommit: inferredCommit,
      };

      if (els.dispatchContextSummary) {
        els.dispatchContextSummary.textContent = '';
        const line1 = document.createElement('div');
        const strong1 = document.createElement('strong');
        strong1.textContent = isFromRoom
          ? `来源群聊：${sourceSession.title || 'Group Chat'}`
          : `来源会话：${sourceSession.title || '新对话'}`;
        line1.appendChild(strong1);
        els.dispatchContextSummary.appendChild(line1);

        if (repo && repo.repo) {
          const line2 = document.createElement('div');
          const refPart = repo.ref ? ` @ ${repo.ref}` : '';
          const commitPart = inferredCommit ? ` · 基准 Commit ${inferredCommit.slice(0, 7)}` : '';
          line2.textContent = `项目仓库：${repo.repo}${refPart}${commitPart}`;
          els.dispatchContextSummary.appendChild(line2);
        } else if (!isFromRoom && sourceSession.workspaceTitle) {
          const line2 = document.createElement('div');
          line2.textContent = `当前工作区：${sourceSession.workspaceTitle}${sourceGitRepo ? `（${sourceGitRepo}）` : ''}`;
          els.dispatchContextSummary.appendChild(line2);
        }
        if (sourceSnippet) {
          const line3 = document.createElement('div');
          line3.textContent = `引用摘录：${sourceSnippet}${rawContent.length > 140 ? '…' : ''}`;
          els.dispatchContextSummary.appendChild(line3);
        }
      }

      els.dispatchTargetsList.textContent = '';
      if (repoName && matchedOnlineHosts.length === 0) {
        const blockBanner = document.createElement('div');
        blockBanner.className = 'wo-blocking-banner';
        blockBanner.setAttribute('role', 'alert');
        blockBanner.textContent = `阻塞提示：当前没有在线节点匹配项目仓库 ${repoName} 的本地工作目录，无法发起派单。请先在目标机器初始化仓库后重试。`;
        els.dispatchTargetsList.appendChild(blockBanner);
      }

      const targetRowControls = [];
      const syncDispatchTargetSelection = (activeHostId) => {
        for (const item of targetRowControls) {
          const active = item.hostId === activeHostId;
          item.radio.checked = active;
          item.row.classList.toggle('is-selected', active);
          item.modelRow.classList.toggle('hidden', !active);
          if (item.wsRow) item.wsRow.classList.toggle('hidden', !active);
        }
        if (els.dispatchConfirmBtn) {
          if (repoName) {
            const activeHost = candidateHosts.find((h) => h.hostId === activeHostId);
            const ready = Boolean(activeHost && activeHost.online && hostMatchMap.get(activeHost.hostId));
            els.dispatchConfirmBtn.disabled = !ready;
          } else {
            els.dispatchConfirmBtn.disabled = false;
          }
        }
      };
      for (const h of candidateHosts) {
        const isSelected = h.hostId === preselectedHostId;
        const matchedWs = hostMatchMap.get(h.hostId);
        const row = document.createElement('div');
        row.className = `dispatch-target-row${isSelected ? ' is-selected' : ''}`;
        row.title = hostTooltip(h);

        const head = document.createElement('label');
        head.className = 'dispatch-target-head';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'dispatch-target-host';
        radio.value = h.hostId;
        radio.checked = isSelected;

        const info = document.createElement('div');
        info.className = 'dispatch-target-info';
        const top = document.createElement('div');
        top.className = 'dispatch-target-top';
        const dot = document.createElement('span');
        dot.className = `dot ${h.online ? 'online' : 'offline'}`;
        const name = document.createElement('span');
        name.className = 'dispatch-target-name';
        name.textContent = h.displayName || h.hostId;
        const adp = document.createElement('span');
        adp.className = 'wo-pill';
        adp.textContent = window.CloudAgentUi.formatAdapterLabel(h);
        top.appendChild(dot);
        top.appendChild(name);
        top.appendChild(adp);
        if (repoName) {
          const matchPill = document.createElement('span');
          matchPill.className = matchedWs ? 'wo-match-pill is-matched' : 'wo-match-pill is-unmatched';
          matchPill.textContent = matchedWs ? '已匹配项目' : '无匹配工作目录';
          top.appendChild(matchPill);
        }
        if (!h.online) {
          const off = document.createElement('span');
          off.className = 'wo-status-pill is-offline';
          off.textContent = '离线';
          top.appendChild(off);
        }
        if (!participantSet.has(h.hostId)) {
          const ext = document.createElement('span');
          ext.className = 'wo-pill';
          ext.textContent = isFromRoom ? '群外在线节点' : '其他在线节点';
          top.appendChild(ext);
        }
        info.appendChild(top);

        const pCfg = (isFromRoom && sourceSession.participantConfigs && sourceSession.participantConfigs[h.hostId]) || {};
        const subParts = [];
        if (h.machine) subParts.push(h.machine);
        if (pCfg.rolePrompt) subParts.push(`角色：${String(pCfg.rolePrompt).slice(0, 24)}`);
        if (subParts.length > 0) {
          const sub = document.createElement('div');
          sub.className = 'dispatch-target-sub';
          sub.textContent = subParts.join(' · ');
          info.appendChild(sub);
        }

        head.appendChild(radio);
        head.appendChild(info);
        row.appendChild(head);

        let wsRow = null;
        if (!isFromRoom) {
          const workspaces = (Array.isArray(h.workspaceTree) ? h.workspaceTree : [])
            .filter((w) => w && w.workspaceId && w.workspaceId !== '__ungrouped__');
          wsRow = document.createElement('div');
          wsRow.className = `dispatch-target-model-row${isSelected ? '' : ' hidden'}`;
          const wsLabel = document.createElement('span');
          wsLabel.className = 'dispatch-target-model-label';
          wsLabel.textContent = '工作区';
          const wsSelect = document.createElement('select');
          wsSelect.className = 'host-select dispatch-target-model-select dispatch-target-workspace-select';
          wsSelect.dataset.hostId = h.hostId;
          wsSelect.setAttribute('aria-label', `${h.displayName || h.hostId} 执行工作区`);

          const defaultWsOpt = document.createElement('option');
          defaultWsOpt.value = '';
          defaultWsOpt.textContent = '默认隔离目录';
          wsSelect.appendChild(defaultWsOpt);

          let defaultWsId = '';
          for (const w of workspaces) {
            const opt = document.createElement('option');
            opt.value = w.workspaceId;
            opt.textContent = w.title || w.workspaceId;
            wsSelect.appendChild(opt);
            if (!defaultWsId && h.hostId === sourceSession.hostId && sourceSession.workspaceId && w.workspaceId === sourceSession.workspaceId) {
              defaultWsId = w.workspaceId;
            } else if (!defaultWsId && sourceGitRepo && w.git && w.git.repo && String(w.git.repo).toLowerCase() === sourceGitRepo.toLowerCase()) {
              defaultWsId = w.workspaceId;
            }
          }
          wsSelect.value = defaultWsId;
          wsRow.appendChild(wsLabel);
          wsRow.appendChild(wsSelect);
          row.appendChild(wsRow);
        }

        const modelRow = document.createElement('div');
        modelRow.className = `dispatch-target-model-row${isSelected ? '' : ' hidden'}`;
        const modelLabel = document.createElement('span');
        modelLabel.className = 'dispatch-target-model-label';
        modelLabel.textContent = '模型';
        const modelSelect = document.createElement('select');
        modelSelect.className = 'host-select dispatch-target-model-select';
        modelSelect.dataset.hostId = h.hostId;
        modelSelect.setAttribute('aria-label', `${h.displayName || h.hostId} 执行模型`);

        const availableModels = Array.isArray(h.models)
          ? h.models.map((m) => (typeof m === 'string' ? m.trim() : String((m && (m.id || m.name)) || '').trim())).filter(Boolean)
          : [];
        const fallbackDefaultModel = h.defaultModel || availableModels[0] || '';
        const defaultOpt = document.createElement('option');
        defaultOpt.value = '';
        defaultOpt.textContent = fallbackDefaultModel ? `默认模型（${fallbackDefaultModel}）` : '默认模型';
        modelSelect.appendChild(defaultOpt);

        const optionSet = new Set(availableModels);
        if (pCfg.model && !optionSet.has(pCfg.model)) {
          optionSet.add(pCfg.model);
        }
        for (const mName of optionSet) {
          const opt = document.createElement('option');
          opt.value = mName;
          opt.textContent = mName;
          modelSelect.appendChild(opt);
        }
        modelSelect.value = pCfg.model || (!isFromRoom && h.hostId === sourceSession.hostId ? (state.selectedModel || '') : '');

        modelRow.appendChild(modelLabel);
        modelRow.appendChild(modelSelect);
        row.appendChild(modelRow);

        targetRowControls.push({ hostId: h.hostId, row, radio, modelRow, wsRow });
        radio.addEventListener('change', () => {
          if (radio.checked) {
            syncDispatchTargetSelection(h.hostId);
          }
        });

        els.dispatchTargetsList.appendChild(row);
      }

      if (els.dispatchModeSelect) {
        const isKid = Boolean(state.member && state.member.role === 'kid');
        const autopilotOpt = els.dispatchModeSelect.querySelector('option[value="autopilot"]');
        if (autopilotOpt) autopilotOpt.disabled = isKid;
        const defaultMode = isKid ? 'hitl' : (state.defaultExecutionMode === 'hitl' ? 'hitl' : 'autopilot');
        els.dispatchModeSelect.value = defaultMode;
        updateDispatchModeHint(defaultMode);
      }
      if (els.dispatchPromptInput) {
        els.dispatchPromptInput.value = [
          '请按以下方案/共识落地实现并完成必要验证：',
          '',
          rawContent,
        ].join('\n');
      }
      if (els.dispatchTitleInput) {
        els.dispatchTitleInput.value = buildDispatchSessionTitle(rawContent, sourceSession.title || '');
      }
      if (els.dispatchModalError) els.dispatchModalError.classList.add('hidden');
      syncDispatchTargetSelection(preselectedHostId);
      els.dispatchModal.classList.remove('hidden');
    }

    if (els.dispatchModeSelect) {
      els.dispatchModeSelect.addEventListener('change', () => {
        updateDispatchModeHint(els.dispatchModeSelect.value);
      });
    }
    if (els.dispatchModalClose) {
      els.dispatchModalClose.addEventListener('click', () => closeDispatchModal());
    }
    if (els.dispatchCancelBtn) {
      els.dispatchCancelBtn.addEventListener('click', () => closeDispatchModal());
    }
    if (els.dispatchModal) {
      els.dispatchModal.addEventListener('click', (e) => {
        if (e.target === els.dispatchModal) closeDispatchModal();
      });
    }
    if (els.dispatchSubmitBtn) {
      els.dispatchSubmitBtn.addEventListener('click', async () => {
        const ctx = pendingDispatchContext || {};
        const roomId = ctx.sourceSession && ctx.sourceSession.sessionId;
        if (!roomId) return;

        const selectedRadio = els.dispatchTargetsList
          ? els.dispatchTargetsList.querySelector('input[type="radio"][name="dispatch-target-host"]:checked')
          : null;
        const targetHostId = selectedRadio ? String(selectedRadio.value || '').trim() : '';
        const modelOverrides = {};
        const workspaceOverrides = {};
        if (els.dispatchTargetsList && targetHostId) {
          const sel = Array.from(els.dispatchTargetsList.querySelectorAll('.dispatch-target-model-select:not(.dispatch-target-workspace-select)'))
            .find((el) => el.dataset.hostId === targetHostId);
          if (sel && sel.value) {
            modelOverrides[targetHostId] = sel.value;
          }
          const wsSel = Array.from(els.dispatchTargetsList.querySelectorAll('.dispatch-target-workspace-select'))
            .find((el) => el.dataset.hostId === targetHostId);
          if (wsSel && wsSel.value) {
            const opt = wsSel.options[wsSel.selectedIndex];
            workspaceOverrides[targetHostId] = {
              workspaceId: wsSel.value,
              workspaceTitle: opt ? opt.textContent : '',
            };
          }
        }
        const isKid = Boolean(state.member && state.member.role === 'kid');
        const executionMode = (els.dispatchModeSelect && els.dispatchModeSelect.value)
          || (isKid ? 'hitl' : (state.defaultExecutionMode === 'hitl' ? 'hitl' : 'autopilot'));
        const prompt = els.dispatchPromptInput ? els.dispatchPromptInput.value.trim() : '';

        if (!targetHostId) {
          if (els.dispatchModalError) {
            els.dispatchModalError.textContent = '请选择 1 位执行人。';
            els.dispatchModalError.classList.remove('hidden');
          }
          return;
        }
        if (!prompt) {
          if (els.dispatchModalError) {
            els.dispatchModalError.textContent = '任务指令不能为空。';
            els.dispatchModalError.classList.remove('hidden');
          }
          return;
        }

        const customTitle = els.dispatchTitleInput ? els.dispatchTitleInput.value.trim() : '';
        const title = (customTitle || buildDispatchSessionTitle(prompt, ctx.sourceSession.title || '')).slice(0, 80);

        els.dispatchSubmitBtn.disabled = true;
        if (els.dispatchModalError) els.dispatchModalError.classList.add('hidden');
        try {
          if (ctx.isFromRoom) {
            const res = await api(`/api/sessions/${encodeURIComponent(roomId)}/work-orders`, {
              method: 'POST',
              body: JSON.stringify({
                title,
                prompt,
                targetHostId,
                targetHostIds: [targetHostId],
                modelOverrides,
                executionMode,
                sourceMessageId: ctx.sourceMessageId || '',
                sourceTurnId: ctx.sourceTurnId || '',
                sourceSnippet: ctx.sourceSnippet || '',
                baselineRef: ctx.baselineRef || '',
                baselineCommit: ctx.baselineCommit || '',
              }),
            });
            const workOrder = res && res.workOrder;
            if (!workOrder || !workOrder.workOrderId) {
              throw new Error('创建派单失败，请重试。');
            }
            upsertRoomWorkOrder(roomId, workOrder);
            closeDispatchModal();
            loadMessages(roomId).catch(() => {});
            openWorkOrderDetail(workOrder.workOrderId);
          } else {
            const wsPick = workspaceOverrides[targetHostId] || {};
            const res = await api('/api/sessions', {
              method: 'POST',
              body: JSON.stringify({
                hostId: targetHostId,
                title,
                workspaceId: wsPick.workspaceId || '',
                workspaceTitle: wsPick.workspaceTitle || '',
                executionMode,
                sourceSessionId: roomId,
                sourceTurnId: ctx.sourceTurnId || '',
                replyToTurnId: ctx.sourceTurnId || '',
                appendDispatchNotice: true,
              }),
            });
            const newSession = res && res.session;
            if (!newSession || !newSession.sessionId) {
              throw new Error('创建执行会话失败，请重试。');
            }
            if (!state.sessions.some((s) => s.sessionId === newSession.sessionId)) {
              state.sessions.unshift(newSession);
            }
            const pickedModel = modelOverrides[targetHostId] || '';
            closeDispatchModal();
            renderSessions();
            state.selectedHostId = targetHostId;
            await selectSession(newSession.sessionId);
            if (pickedModel) {
              state.selectedModel = pickedModel;
              els.modelSelect.value = pickedModel;
              updateModelSelectLabel();
            }
            await dispatchTurn({
              prompt,
              attachments: [],
              deliveryMode: 'normal',
              executionModeOverride: executionMode,
            });
          }
        } catch (err) {
          if (els.dispatchModalError) {
            els.dispatchModalError.textContent = (err && err.message) || '派单失败，请重试。';
            els.dispatchModalError.classList.remove('hidden');
          }
        } finally {
          els.dispatchSubmitBtn.disabled = false;
        }
      });
    }

    return {
      updateDispatchModeHint,
      closeDispatchModal,
      extractDispatchTaskSummary,
      buildDispatchSessionTitle,
      openDispatchModal,
    };
  }

  window.HubWorkOrderDispatch = {
    create: createWorkOrderDispatch,
    extractDispatchTaskSummary,
    buildDispatchSessionTitle,
  };
})();

(() => {
  'use strict';

  function createRoomMembersUI(deps) {
    const {
      state,
      els,
      branding,
      ROOM_ROLE_PROMPT_MAX_CHARS,
      formatModelLabel,
      getDraftRoomProjectRepo,
      matchHostWorkspaceForRepo,
      getActiveCapabilities,
      triggerRoomRepoInit,
      resolveRoomWorkspaceSummary,
      getDraftRoomToolkits,
      formatRoleSummaryText,
      getHostInfo,
      hostTooltip,
      closeRoomMemberModal,
      syncRoomSameHostBadges,
      getDraftParticipantHostId,
      syncRoomCardLeadBadges,
      rerenderAllRoomModalCards,
      updateRoomToolkitsCountBadge,
      renderRoomToolkitPresets,
      getSidebarOrderedHosts,
      getSavedHostModel,
      toggleSidebar,
      setRoomExistingToolkits,
    } = deps;

    function renderRoomAgentCardSummary(card, host, participantId = '') {
      if (!card || !host) return;
      const pid = participantId || card.dataset.participantId || host.hostId;
      const cfg = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
      const nameEl = card.querySelector('.room-agent-name');
      if (nameEl) {
        nameEl.textContent = (cfg.displayName && String(cfg.displayName).trim()) || host.displayName || pid;
      }
      const summaryEl = card.querySelector('.room-agent-summary');
      if (!summaryEl) return;
      summaryEl.textContent = '';

      const tags = document.createElement('div');
      tags.className = 'room-agent-summary-tags';

      const modelPill = document.createElement('span');
      modelPill.className = `room-summary-pill${cfg.model ? ' is-custom' : ''}`;
      modelPill.textContent = cfg.model ? `模型：${formatModelLabel(cfg.model)}` : '默认模型';
      if (cfg.model) modelPill.title = cfg.model;
      tags.appendChild(modelPill);

      const draftRepo = getDraftRoomProjectRepo();
      if (draftRepo && !draftRepo.error && draftRepo.repo) {
        const match = matchHostWorkspaceForRepo(host, draftRepo.repo, cfg.workspaceId || '');
        const pendingKey = `${host.hostId}|${draftRepo.repo}`;
        const pending = state.roomRepoInitPending.get(pendingKey);

        if (match.status === 'ready' && match.matched) {
          const g = match.matched.git || {};
          const refLabel = [g.branch, g.commit].filter(Boolean).join('@') || '已就绪';
          const readyPill = document.createElement('span');
          readyPill.className = 'room-summary-pill room-repo-pill is-ready';
          readyPill.textContent = `✓ ${refLabel}`;
          readyPill.title = match.matched.path || draftRepo.repo;
          tags.appendChild(readyPill);

          if (g.dirty) {
            const dirtyPill = document.createElement('span');
            dirtyPill.className = 'room-summary-pill room-repo-pill is-dirty';
            dirtyPill.textContent = '有未提交修改';
            tags.appendChild(dirtyPill);
          }
        } else if (match.status === 'ambiguous') {
          const ambPill = document.createElement('span');
          ambPill.className = 'room-summary-pill room-repo-pill is-warn';
          ambPill.textContent = `⚠ 命中 ${match.candidates.length} 个目录`;
          tags.appendChild(ambPill);
        } else if (pending && pending.status === 'cloning') {
          const cloningPill = document.createElement('span');
          cloningPill.className = 'room-summary-pill room-repo-pill is-warn';
          cloningPill.textContent = '正在克隆…';
          tags.appendChild(cloningPill);
        } else if (!host.online) {
          const offPill = document.createElement('span');
          offPill.className = 'room-summary-pill room-repo-pill is-offline';
          offPill.textContent = '节点离线';
          tags.appendChild(offPill);
        } else {
          const initPill = document.createElement('span');
          initPill.className = 'room-summary-pill room-repo-pill is-warn';
          const hostCaps = getActiveCapabilities(host);
          initPill.textContent = !hostCaps.supportsRepoInit
            ? '该节点不支持本地克隆'
            : (pending && pending.status === 'error'
              ? `克隆失败：${pending.error}`
              : '待初始化');
          tags.appendChild(initPill);

          if (state.editingRoomId && hostCaps.supportsRepoInit) {
            const initBtn = document.createElement('button');
            initBtn.type = 'button';
            initBtn.className = 'room-init-btn';
            initBtn.textContent = '确认克隆';
            initBtn.addEventListener('click', () => {
              triggerRoomRepoInit({
                sessionId: state.editingRoomId,
                hostId: host.hostId,
                targetType: 'project',
                repoSpec: draftRepo,
                hostDisplayName: host.displayName || host.hostId,
              });
            });
            tags.appendChild(initBtn);
          }
        }
        summaryEl.appendChild(tags);

        if (match.status === 'ambiguous' && match.candidates.length > 1) {
          const sel = document.createElement('select');
          sel.className = 'host-select room-disambiguate-select';
          const placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = '请选择该节点要绑定的本地目录…';
          sel.appendChild(placeholder);
          for (const c of match.candidates) {
            const opt = document.createElement('option');
            opt.value = String(c.workspaceId);
            const g = c.git || {};
            const suffix = [g.branch, g.commit, g.dirty ? 'dirty' : ''].filter(Boolean).join(' · ');
            opt.textContent = `${c.title || c.path}${suffix ? ` (${suffix})` : ''}`;
            sel.appendChild(opt);
          }
          sel.addEventListener('change', () => {
            const picked = match.candidates.find((c) => String(c.workspaceId) === sel.value);
            if (!picked) return;
            state.roomDraftConfigs[pid] = {
              ...(state.roomDraftConfigs[pid] || {}),
              ...(pid !== host.hostId ? { hostId: host.hostId } : {}),
              workspaceId: String(picked.workspaceId),
              workspaceTitle: picked.title || '',
              workspacePath: picked.path || '',
            };
            renderRoomAgentCardSummary(card, host, pid);
          });
          summaryEl.appendChild(sel);
        }

        if (match.status === 'needs_init' && !state.editingRoomId) {
          const hint = document.createElement('div');
          hint.className = 'room-inline-hint';
          hint.textContent = '创建群聊后，在「管理群成员」中点击「确认克隆」即可初始化该节点（保存时不会悄悄下载）。';
          summaryEl.appendChild(hint);
        }
      } else {
        const wsLabel = resolveRoomWorkspaceSummary(host, cfg);
        const wsPill = document.createElement('span');
        wsPill.className = `room-summary-pill${cfg.workspaceId ? ' is-custom' : ''}`;
        wsPill.textContent = cfg.workspaceId ? `目录：${wsLabel}` : wsLabel;
        wsPill.title = wsLabel;
        tags.appendChild(wsPill);
        summaryEl.appendChild(tags);
      }

      const draftToolkits = getDraftRoomToolkits();
      if (draftToolkits.length > 0) {
        const tkRow = document.createElement('div');
        tkRow.className = 'room-agent-summary-tags room-toolkit-status-row';
        for (const tk of draftToolkits) {
          const m = matchHostWorkspaceForRepo(host, tk.repo);
          const pKey = `${host.hostId}|${tk.repo}`;
          const pending = state.roomRepoInitPending.get(pKey);
          const pill = document.createElement('span');
          if (m.status === 'ready') {
            pill.className = 'room-summary-pill room-repo-pill is-ready';
            pill.textContent = `工具箱 ${tk.name} ✓`;
            tkRow.appendChild(pill);
          } else if (pending && pending.status === 'cloning') {
            pill.className = 'room-summary-pill room-repo-pill is-warn';
            pill.textContent = `${tk.name} 克隆中…`;
            tkRow.appendChild(pill);
          } else {
            pill.className = `room-summary-pill room-repo-pill ${host.online ? 'is-warn' : 'is-offline'}`;
            pill.textContent = host.online ? `${tk.name} 待初始化` : `${tk.name} 离线`;
            tkRow.appendChild(pill);
            if (host.online && state.editingRoomId) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'room-init-btn';
              btn.textContent = '克隆';
              btn.addEventListener('click', () => {
                triggerRoomRepoInit({
                  sessionId: state.editingRoomId,
                  hostId: host.hostId,
                  targetType: 'toolkit',
                  repoSpec: tk,
                  toolkitId: tk.id,
                  hostDisplayName: host.displayName || host.hostId,
                });
              });
              tkRow.appendChild(btn);
            }
          }
        }
        summaryEl.appendChild(tkRow);
      }

      const rolePreview = document.createElement('div');
      const roleText = String(cfg.rolePrompt || '').trim();
      rolePreview.className = `room-agent-role-preview${roleText ? ' has-role' : ''}`;
      if (roleText) {
        const roleSpan = document.createElement('span');
        roleSpan.className = 'room-agent-role-text';
        roleSpan.textContent = `职责：${formatRoleSummaryText(roleText)}`;
        const lenBadge = document.createElement('span');
        lenBadge.className = 'room-agent-role-len';
        lenBadge.textContent = `${roleText.length} 字`;
        rolePreview.appendChild(roleSpan);
        rolePreview.appendChild(lenBadge);
      } else {
        rolePreview.textContent = '职责提示词：未设置（点击「配置」填写本群职责）';
      }
      summaryEl.appendChild(rolePreview);
    }

    function updateRoomMemberRoleCount() {
      if (!els.roomMemberRoleCount || !els.roomMemberRoleInput) return;
      const len = els.roomMemberRoleInput.value.length;
      els.roomMemberRoleCount.textContent = `${len} / ${ROOM_ROLE_PROMPT_MAX_CHARS}`;
    }

    function openRoomMemberModal(participantId) {
      if (!els.roomMemberModal || !participantId) return;
      const pid = String(participantId);
      const cfg = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
      const hostId = (cfg.hostId && String(cfg.hostId)) || pid;
      const host = getHostInfo(hostId);
      if (!host) return;
      state.editingRoomMemberHostId = pid;

      if (els.roomMemberStatusDot) {
        els.roomMemberStatusDot.className = `status-dot ${host.online ? 'online' : 'offline'}`;
      }
      const displayName = (cfg.displayName && String(cfg.displayName).trim()) || host.displayName || pid;
      if (els.roomMemberModalTitle) {
        els.roomMemberModalTitle.textContent = displayName;
        els.roomMemberModalTitle.title = hostTooltip(host);
      }
      const leadId = els.roomLeadSelect ? (els.roomLeadSelect.value || '') : '';
      if (els.roomMemberLeadBadge) {
        els.roomMemberLeadBadge.classList.toggle('hidden', leadId !== pid);
      }
      if (els.roomMemberMeta) {
        els.roomMemberMeta.title = hostTooltip(host);
        els.roomMemberMeta.textContent = [
          `宿主机：${host.displayName || host.hostId}`,
          window.CloudAgentUi.formatAdapterLabel(host),
          host.machine || '',
        ].filter(Boolean).join(' · ');
      }
      if (els.roomMemberDisplayNameInput) {
        els.roomMemberDisplayNameInput.value = cfg.displayName || '';
        els.roomMemberDisplayNameInput.placeholder = `${host.displayName || host.hostId}（留空默认使用宿主机名）`;
      }

      if (els.roomMemberModelSelect) {
        els.roomMemberModelSelect.textContent = '';
        const defModelOpt = document.createElement('option');
        defModelOpt.value = '';
        defModelOpt.textContent = '默认模型';
        els.roomMemberModelSelect.appendChild(defModelOpt);
        const hostModels = Array.isArray(host.models) ? host.models.map((m) => (typeof m === 'string' ? { id: m.trim(), label: m.trim() } : { id: String(m?.id || m?.name || '').trim(), label: String(m?.label || m?.id || m?.name || '').trim() })).filter((m) => m.id) : [];
        if (cfg.model && !hostModels.some((m) => m.id === cfg.model)) {
          const savedOpt = document.createElement('option');
          savedOpt.value = cfg.model;
          savedOpt.textContent = cfg.model;
          els.roomMemberModelSelect.appendChild(savedOpt);
        }
        for (const m of hostModels) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.label || m.id;
          els.roomMemberModelSelect.appendChild(opt);
        }
        els.roomMemberModelSelect.value = cfg.model || '';
      }

      if (els.roomMemberWorkspaceSelect) {
        els.roomMemberWorkspaceSelect.textContent = '';
        const defWsOpt = document.createElement('option');
        defWsOpt.value = '';
        defWsOpt.textContent = '默认隔离目录';
        els.roomMemberWorkspaceSelect.appendChild(defWsOpt);
        const tree = Array.isArray(host.workspaceTree) ? host.workspaceTree.filter((w) => w && w.workspaceId && w.path) : [];
        if (cfg.workspaceId && !tree.some((w) => String(w.workspaceId) === String(cfg.workspaceId))) {
          const savedWsOpt = document.createElement('option');
          savedWsOpt.value = cfg.workspaceId;
          savedWsOpt.textContent = cfg.workspaceTitle || cfg.workspacePath || cfg.workspaceId;
          els.roomMemberWorkspaceSelect.appendChild(savedWsOpt);
        }
        for (const w of tree) {
          const opt = document.createElement('option');
          opt.value = String(w.workspaceId);
          opt.textContent = w.title || w.path;
          els.roomMemberWorkspaceSelect.appendChild(opt);
        }
        els.roomMemberWorkspaceSelect.value = cfg.workspaceId || '';
      }

      if (els.roomMemberRoleInput) {
        els.roomMemberRoleInput.value = cfg.rolePrompt || '';
        updateRoomMemberRoleCount();
      }

      els.roomMemberModal.classList.remove('hidden');
      if (pid !== hostId && els.roomMemberDisplayNameInput) {
        setTimeout(() => {
          els.roomMemberDisplayNameInput.focus();
          els.roomMemberDisplayNameInput.select();
        }, 30);
      } else if (els.roomMemberRoleInput) {
        setTimeout(() => {
          els.roomMemberRoleInput.focus();
        }, 30);
      }
    }

    function applyRoomMemberDraft() {
      const pid = state.editingRoomMemberHostId;
      if (!pid) {
        closeRoomMemberModal();
        return;
      }
      const prev = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
      const hostId = (prev.hostId && String(prev.hostId)) || pid;
      const host = getHostInfo(hostId);
      const displayName = els.roomMemberDisplayNameInput
        ? els.roomMemberDisplayNameInput.value.replace(/[\r\n]+/g, ' ').trim().slice(0, 60)
        : '';
      const model = els.roomMemberModelSelect ? els.roomMemberModelSelect.value.trim() : '';
      const workspaceId = els.roomMemberWorkspaceSelect ? els.roomMemberWorkspaceSelect.value.trim() : '';
      const rolePrompt = els.roomMemberRoleInput
        ? els.roomMemberRoleInput.value.replace(/\r\n?/g, '\n').trim().slice(0, ROOM_ROLE_PROMPT_MAX_CHARS)
        : '';

      let workspaceTitle = '';
      let workspacePath = '';
      if (workspaceId) {
        const tree = host && Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
        const found = tree.find((w) => w && String(w.workspaceId) === workspaceId);
        if (found) {
          workspaceTitle = found.title || '';
          workspacePath = found.path || '';
        } else if (prev.workspaceId === workspaceId) {
          workspaceTitle = prev.workspaceTitle || '';
          workspacePath = prev.workspacePath || '';
        }
      }

      const isExtra = hostId !== pid;
      if (isExtra || displayName || model || workspaceId || rolePrompt) {
        state.roomDraftConfigs[pid] = {
          ...(isExtra ? { hostId } : {}),
          ...(displayName ? { displayName } : {}),
          ...(model ? { model } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceTitle ? { workspaceTitle } : {}),
          ...(workspacePath ? { workspacePath } : {}),
          ...(rolePrompt ? { rolePrompt } : {}),
        };
      } else {
        delete state.roomDraftConfigs[pid];
      }

      if (els.roomAgentsChecks && host) {
        const card = Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'))
          .find((el) => (el.dataset.participantId || el.dataset.hostId) === pid);
        if (card) renderRoomAgentCardSummary(card, host, pid);
      }
      syncRoomLeadSelectOptions();
      closeRoomMemberModal();
    }

    function syncRoomAgentsSelectAll() {
      if (!els.roomAgentsSelectAll || !els.roomAgentsChecks) return;
      const boxes = Array.from(els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]'));
      for (const cb of boxes) {
        const card = cb.closest('.room-agent-card');
        const summary = card && card.querySelector('.room-agent-summary');
        const cfgBtn = card && card.querySelector('.room-agent-config-btn');
        if (summary) summary.classList.toggle('hidden', !cb.checked);
        if (cfgBtn) cfgBtn.classList.toggle('hidden', !cb.checked);
        if (card) card.classList.toggle('is-selected', cb.checked);
      }
      const total = boxes.length;
      if (els.roomAgentsSelectAllWrap) {
        els.roomAgentsSelectAllWrap.classList.toggle('hidden', total === 0);
      }
      if (total === 0) {
        els.roomAgentsSelectAll.checked = false;
        els.roomAgentsSelectAll.indeterminate = false;
        if (els.roomAgentsSelectAllLabel) els.roomAgentsSelectAllLabel.textContent = '全选';
        return;
      }
      const checkedCount = boxes.filter((el) => el.checked).length;
      els.roomAgentsSelectAll.checked = checkedCount === total;
      els.roomAgentsSelectAll.indeterminate = checkedCount > 0 && checkedCount < total;
      if (els.roomAgentsSelectAllLabel) {
        els.roomAgentsSelectAllLabel.textContent = `全选 (${checkedCount}/${total})`;
      }
      if (els.roomRandomizeModelsBtn) {
        els.roomRandomizeModelsBtn.disabled = checkedCount === 0;
      }
      if (checkedCount > 0 && els.roomModalError) {
        els.roomModalError.classList.add('hidden');
        els.roomModalError.textContent = '';
      }
      syncRoomSameHostBadges();
      syncRoomLeadSelectOptions();
    }

    function pickRandomRoomLead(candidateIds) {
      const ids = Array.isArray(candidateIds) ? candidateIds.filter(Boolean) : [];
      if (ids.length === 0) return '';
      const onlineIds = ids.filter((pid) => Boolean(getHostInfo(getDraftParticipantHostId(pid))?.online));
      const pool = onlineIds.length > 0 ? onlineIds : ids;
      return pool[Math.floor(Math.random() * pool.length)] || '';
    }

    function syncRoomLeadSelectOptions(preferredLead = null) {
      if (!els.roomLeadSelect || !els.roomAgentsChecks) return;
      const prevVal = preferredLead !== null ? String(preferredLead || '') : (els.roomLeadSelect.value || '');
      const checkedIds = Array.from(els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]:checked'))
        .map((cb) => cb.value)
        .filter(Boolean);
      els.roomLeadSelect.textContent = '';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '随机指派在线群主';
      els.roomLeadSelect.appendChild(noneOpt);
      for (const pid of checkedIds) {
        const draft = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
        const hostId = (draft.hostId && String(draft.hostId)) || pid;
        const h = getHostInfo(hostId);
        const selectedModel = String(draft.model || '').trim();
        const defaultModel = (h && Array.isArray(h.models) && h.models[0]) ? (typeof h.models[0] === 'string' ? h.models[0] : String(h.models[0].label || h.models[0].id || '')) : '';
        const modelLabel = selectedModel || (defaultModel ? `默认: ${defaultModel}` : '默认模型');
        const offlineSuffix = (h && h.online) ? '' : '（离线）';
        const labelName = (draft.displayName && String(draft.displayName).trim()) || (h && h.displayName) || pid;
        const opt = document.createElement('option');
        opt.value = pid;
        opt.textContent = `${labelName} · ${modelLabel}${offlineSuffix}`;
        els.roomLeadSelect.appendChild(opt);
      }
      if (checkedIds.includes(prevVal)) {
        els.roomLeadSelect.value = prevVal;
      } else if (checkedIds.length > 0) {
        els.roomLeadSelect.value = pickRandomRoomLead(checkedIds);
      } else {
        els.roomLeadSelect.value = '';
      }
      syncRoomCardLeadBadges();
    }

    if (els.roomLeadSelect) {
      els.roomLeadSelect.addEventListener('change', () => {
        syncRoomCardLeadBadges();
      });
    }
    if (els.roomRepoInput) {
      els.roomRepoInput.addEventListener('input', () => rerenderAllRoomModalCards());
    }
    if (els.roomRepoRefInput) {
      els.roomRepoRefInput.addEventListener('input', () => rerenderAllRoomModalCards());
    }
    if (els.roomToolkitCustomInput) {
      els.roomToolkitCustomInput.addEventListener('input', () => {
        updateRoomToolkitsCountBadge();
        rerenderAllRoomModalCards();
      });
    }

    function generateExtraParticipantId(hostId) {
      const base = String(hostId || 'agent').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48) || 'agent';
      const existing = new Set(
        els.roomAgentsChecks
          ? Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card')).map((c) => c.dataset.participantId || c.dataset.hostId || '')
          : [],
      );
      let idx = 2;
      while (existing.has(`${base}__r${idx}`)) idx += 1;
      return `${base}__r${idx}`;
    }

    function buildRoomParticipantCard(pid, host, { checked = false, isExtra = false } = {}) {
      const card = document.createElement('div');
      card.className = `room-agent-card${checked ? ' is-selected' : ''}${isExtra ? ' is-extra-participant' : ''}`;
      card.title = hostTooltip(host);
      card.dataset.hostId = host.hostId;
      card.dataset.participantId = pid;

      const topRow = document.createElement('div');
      topRow.className = 'room-agent-card-top';

      const label = document.createElement('label');
      label.className = 'room-agent-check-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = pid;
      cb.checked = checked;
      const dot = document.createElement('span');
      dot.className = `status-dot ${host.online ? 'online' : 'offline'}`;
      const nameWrap = document.createElement('span');
      nameWrap.className = 'room-agent-name-wrap';
      const cfg = (state.roomDraftConfigs && state.roomDraftConfigs[pid]) || {};
      const name = document.createElement('span');
      name.className = 'room-agent-name';
      name.textContent = (cfg.displayName && String(cfg.displayName).trim()) || host.displayName || pid;
      const leadBadge = document.createElement('span');
      leadBadge.className = 'room-lead-pill room-card-lead-badge hidden';
      branding.setDisplayRole(leadBadge, 'lead');
      const sameHostBadge = document.createElement('span');
      sameHostBadge.className = 'room-same-host-pill hidden';
      sameHostBadge.textContent = '同机';
      const meta = document.createElement('span');
      meta.className = 'room-agent-check-meta';
      meta.textContent = [
        isExtra ? `宿主机：${host.displayName || host.hostId}` : '',
        window.CloudAgentUi.formatAdapterLabel(host),
        host.machine || '',
      ].filter(Boolean).join(' · ');
      nameWrap.appendChild(name);
      nameWrap.appendChild(leadBadge);
      nameWrap.appendChild(sameHostBadge);
      nameWrap.appendChild(meta);
      label.appendChild(cb);
      label.appendChild(dot);
      label.appendChild(nameWrap);
      topRow.appendChild(label);

      const actions = document.createElement('div');
      actions.className = 'room-agent-card-actions';

      if (!isExtra) {
        const addRoleBtn = document.createElement('button');
        addRoleBtn.type = 'button';
        addRoleBtn.className = `room-agent-add-role-btn${checked ? '' : ' hidden'}`;
        addRoleBtn.textContent = '+ 加角色';
        addRoleBtn.addEventListener('click', () => {
          if (!els.roomAgentsChecks) return;
          const checkedCount = els.roomAgentsChecks.querySelectorAll('input[type="checkbox"]:checked').length;
          if (checkedCount >= 8) return;
          const newPid = generateExtraParticipantId(host.hostId);
          const sameHostCards = Array.from(els.roomAgentsChecks.querySelectorAll('.room-agent-card'))
            .filter((el) => el.dataset.hostId === host.hostId);
          const nextNum = sameHostCards.length + 1;
          state.roomDraftConfigs[newPid] = {
            hostId: host.hostId,
            displayName: `${host.displayName || host.hostId} · 角色 ${nextNum}`,
          };
          const newCard = buildRoomParticipantCard(newPid, host, { checked: true, isExtra: true });
          const lastSameHostCard = sameHostCards[sameHostCards.length - 1] || card;
          if (lastSameHostCard && lastSameHostCard.nextSibling) {
            els.roomAgentsChecks.insertBefore(newCard, lastSameHostCard.nextSibling);
          } else {
            els.roomAgentsChecks.appendChild(newCard);
          }
          syncRoomAgentsSelectAll();
          openRoomMemberModal(newPid);
        });
        actions.appendChild(addRoleBtn);
      } else {
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'room-agent-remove-role-btn';
        removeBtn.textContent = '移除';
        removeBtn.setAttribute('aria-label', `移除 ${name.textContent}`);
        removeBtn.addEventListener('click', () => {
          delete state.roomDraftConfigs[pid];
          card.remove();
          syncRoomAgentsSelectAll();
        });
        actions.appendChild(removeBtn);
      }

      const cfgBtn = document.createElement('button');
      cfgBtn.type = 'button';
      cfgBtn.className = `room-agent-config-btn${checked ? '' : ' hidden'}`;
      cfgBtn.textContent = '配置';
      cfgBtn.setAttribute('aria-label', `配置 ${name.textContent}`);
      cfgBtn.addEventListener('click', () => openRoomMemberModal(pid));
      actions.appendChild(cfgBtn);

      topRow.appendChild(actions);
      card.appendChild(topRow);

      const summary = document.createElement('div');
      summary.className = `room-agent-summary${checked ? '' : ' hidden'}`;
      card.appendChild(summary);
      renderRoomAgentCardSummary(card, host, pid);

      cb.addEventListener('change', () => {
        syncRoomAgentsSelectAll();
      });

      return card;
    }

    function openRoomModal(roomSession = null, { focusTitle = false } = {}) {
      if (!els.roomModal || !els.roomAgentsChecks) return;
      closeRoomMemberModal();
      state.editingRoomId = roomSession ? roomSession.sessionId : null;
      state.roomDraftConfigs = {};
      if (els.roomModalTitle) els.roomModalTitle.textContent = roomSession ? '管理 Group Chat' : '新建 Group Chat';
      if (els.roomSaveBtn) els.roomSaveBtn.textContent = roomSession ? '保存修改' : '创建 Group Chat';
      if (els.roomTitleInput) els.roomTitleInput.value = roomSession ? (roomSession.title || '') : '';
      const existingRepo = (roomSession && roomSession.projectRepo && typeof roomSession.projectRepo === 'object')
        ? roomSession.projectRepo
        : null;
      if (els.roomRepoInput) els.roomRepoInput.value = existingRepo ? (existingRepo.url || existingRepo.repo || '') : '';
      if (els.roomRepoRefInput) els.roomRepoRefInput.value = existingRepo ? (existingRepo.ref || '') : '';
      const existingToolkits = (roomSession && Array.isArray(roomSession.toolkits)) ? roomSession.toolkits : [];
      setRoomExistingToolkits(existingToolkits);
      const customToolkits = existingToolkits
        .map((t) => t?.url || t?.repo)
        .filter(Boolean);
      if (els.roomToolkitCustomInput) els.roomToolkitCustomInput.value = customToolkits.join(', ');
      renderRoomToolkitPresets(existingToolkits);
      if (els.roomToolkitsDetails) els.roomToolkitsDetails.open = existingToolkits.length > 0;
      updateRoomToolkitsCountBadge();
      if (els.roomMaxHopsInput) {
        els.roomMaxHopsInput.value = String(roomSession && Number.isFinite(Number(roomSession.maxHops)) ? roomSession.maxHops : 5);
      }
      if (els.roomMaxParallelInput) {
        els.roomMaxParallelInput.value = String(roomSession && Number.isFinite(Number(roomSession.maxParallelWorkers)) ? roomSession.maxParallelWorkers : 5);
      }
      if (els.roomModalError) {
        els.roomModalError.classList.add('hidden');
        els.roomModalError.textContent = '';
      }
      els.roomAgentsChecks.textContent = '';
      const orderedHosts = getSidebarOrderedHosts(state.hosts);
      const existingParticipants = (roomSession && Array.isArray(roomSession.participants))
        ? roomSession.participants
        : [];
      const selectedSet = new Set(
        roomSession ? existingParticipants : orderedHosts.map((h) => h.hostId),
      );
      if (orderedHosts.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'qr-meta';
        empty.textContent = '暂无可用 Agent 节点，请先在设置中注册并上线节点。';
        els.roomAgentsChecks.appendChild(empty);
      } else {
        const existingCfgs = (roomSession && roomSession.participantConfigs && typeof roomSession.participantConfigs === 'object')
          ? roomSession.participantConfigs
          : {};
        const extraByHost = new Map();
        for (const pid of existingParticipants) {
          const cfg = (existingCfgs[pid] && typeof existingCfgs[pid] === 'object') ? existingCfgs[pid] : {};
          const hid = (cfg.hostId && String(cfg.hostId)) || pid;
          if (pid !== hid) {
            if (!extraByHost.has(hid)) extraByHost.set(hid, []);
            extraByHost.get(hid).push(pid);
          }
        }
        for (const h of orderedHosts) {
          const cfg = (existingCfgs[h.hostId] && typeof existingCfgs[h.hostId] === 'object') ? existingCfgs[h.hostId] : {};
          const inheritedModel = !roomSession ? getSavedHostModel(h) : '';
          const initialModel = String(cfg.model || inheritedModel || '').trim();
          if (cfg.displayName || initialModel || cfg.workspaceId || cfg.rolePrompt) {
            state.roomDraftConfigs[h.hostId] = {
              ...(cfg.displayName ? { displayName: String(cfg.displayName) } : {}),
              ...(initialModel ? { model: initialModel } : {}),
              ...(cfg.workspaceId ? { workspaceId: String(cfg.workspaceId) } : {}),
              ...(cfg.workspaceTitle ? { workspaceTitle: String(cfg.workspaceTitle) } : {}),
              ...(cfg.workspacePath ? { workspacePath: String(cfg.workspacePath) } : {}),
              ...(cfg.rolePrompt ? { rolePrompt: String(cfg.rolePrompt) } : {}),
            };
          }
          const card = buildRoomParticipantCard(h.hostId, h, {
            checked: selectedSet.has(h.hostId),
            isExtra: false,
          });
          els.roomAgentsChecks.appendChild(card);

          const extras = extraByHost.get(h.hostId) || [];
          for (const extraPid of extras) {
            const ecfg = (existingCfgs[extraPid] && typeof existingCfgs[extraPid] === 'object') ? existingCfgs[extraPid] : {};
            state.roomDraftConfigs[extraPid] = {
              hostId: h.hostId,
              ...(ecfg.displayName ? { displayName: String(ecfg.displayName) } : {}),
              ...(ecfg.model ? { model: String(ecfg.model) } : {}),
              ...(ecfg.workspaceId ? { workspaceId: String(ecfg.workspaceId) } : {}),
              ...(ecfg.workspaceTitle ? { workspaceTitle: String(ecfg.workspaceTitle) } : {}),
              ...(ecfg.workspacePath ? { workspacePath: String(ecfg.workspacePath) } : {}),
              ...(ecfg.rolePrompt ? { rolePrompt: String(ecfg.rolePrompt) } : {}),
            };
            const extraCard = buildRoomParticipantCard(extraPid, h, {
              checked: selectedSet.has(extraPid),
              isExtra: true,
            });
            els.roomAgentsChecks.appendChild(extraCard);
          }
        }
      }
      syncRoomAgentsSelectAll();
      const initialLead = roomSession
        ? (roomSession.leadHostId || pickRandomRoomLead(Array.from(selectedSet)))
        : pickRandomRoomLead(Array.from(selectedSet));
      syncRoomLeadSelectOptions(initialLead);
      els.roomModal.classList.remove('hidden');
      toggleSidebar(false);
      if (focusTitle && els.roomTitleInput) {
        setTimeout(() => {
          els.roomTitleInput.focus();
          els.roomTitleInput.select();
        }, 30);
      }
    }

    return {
      renderRoomAgentCardSummary,
      updateRoomMemberRoleCount,
      openRoomMemberModal,
      applyRoomMemberDraft,
      syncRoomAgentsSelectAll,
      pickRandomRoomLead,
      syncRoomLeadSelectOptions,
      generateExtraParticipantId,
      buildRoomParticipantCard,
      openRoomModal,
    };
  }

  window.HubRoomMembersUI = {
    create: createRoomMembersUI,
  };
})();

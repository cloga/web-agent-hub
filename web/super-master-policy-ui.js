(() => {
  'use strict';

  function createSuperMasterPolicyUI(deps) {
    const {
      state,
      els,
      api,
      nav,
      branding,
      smPanelState,
      hostTooltip,
      getActiveSession,
      renderSuperMasterTopbarBadges,
      renderToolkitCatalog,
      rememberSuperMasterTransition,
      selectSession,
      runCoordinatorPhase,
      countCoordinatorQueuedTurns,
      resetSuperMasterSession,
      openSuperMasterLedgerModal,
      closeSuperMasterLedgerModal,
      loadSuperMasterPanelState,
      getCoordinatorSettings,
      setCoordinatorSettings,
    } = deps;

    function renderSuperMasterPolicyForm() {
      if (!els.smPolicyActionsList || !els.smPolicyCustomList) return;
      const draft = smPanelState.draftPolicy || smPanelState.policy;
      if (els.smBehaviorLocalEditSelect) {
        els.smBehaviorLocalEditSelect.value = (draft && draft.localEditPolicy) || 'orchestrate_only';
      }
      if (els.smBehaviorDelegationSelect) {
        els.smBehaviorDelegationSelect.value = (draft && draft.delegationMode) || 'strict';
      }
      if (els.smBehaviorVerificationSelect) {
        els.smBehaviorVerificationSelect.value = (draft && draft.verificationMode) || 'strict';
      }
      const actionsMap = (draft && draft.actionRules) || {};
      els.smPolicyActionsList.textContent = '';

      for (const def of smPanelState.policyActions) {
        const row = document.createElement('div');
        row.className = 'sm-policy-row';

        const info = document.createElement('div');
        info.className = 'sm-policy-row-info';
        const label = document.createElement('div');
        label.className = 'sm-policy-row-label';
        label.textContent = coordinatorActionLabel(def.key, def.label);
        const desc = document.createElement('div');
        desc.className = 'sm-policy-row-desc';
        const descriptionKey = `coordinatorActionDescription_${def.key}`;
        desc.textContent = window.SidebarI18n.has(descriptionKey) ? nav(descriptionKey) : def.description;
        info.appendChild(label);
        info.appendChild(desc);

        const seg = document.createElement('div');
        seg.className = 'sm-policy-seg';
        const cur = actionsMap[def.key] || 'allow';
        for (const decision of ['allow', 'confirm', 'deny']) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `sm-policy-seg-btn${cur === decision ? ` active is-${decision}` : ''}`;
          btn.textContent = nav(`coordinatorDecision_${decision}`);
          btn.addEventListener('click', () => {
            if (!smPanelState.draftPolicy) {
              smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
            }
            if (!smPanelState.draftPolicy.actionRules) smPanelState.draftPolicy.actionRules = {};
            smPanelState.draftPolicy.actionRules[def.key] = decision;
            renderSuperMasterPolicyForm();
          });
          seg.appendChild(btn);
        }

        row.appendChild(info);
        row.appendChild(seg);
        els.smPolicyActionsList.appendChild(row);
      }

      els.smPolicyCustomList.textContent = '';
      const guards = Array.isArray(draft && draft.customGuards) ? draft.customGuards : [];
      if (guards.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'sm-policy-empty-hint';
        hint.textContent = nav('coordinatorNone');
        els.smPolicyCustomList.appendChild(hint);
      } else {
        guards.forEach((rule, idx) => {
          const chip = document.createElement('div');
          chip.className = 'sm-policy-custom-item';
          const span = document.createElement('span');
          span.textContent = rule;
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'btn-ghost-sm';
          del.textContent = nav('coordinatorRemove');
          del.addEventListener('click', () => {
            smPanelState.draftPolicy.customGuards.splice(idx, 1);
            renderSuperMasterPolicyForm();
          });
          chip.appendChild(span);
          chip.appendChild(del);
          els.smPolicyCustomList.appendChild(chip);
        });
      }
    }

    function renderSuperMasterCapabilityPacks() {
      if (!els.smCapList) return;
      const draft = smPanelState.draftPolicy || smPanelState.policy;
      const packs = Array.isArray(draft && draft.capabilityPacks) ? draft.capabilityPacks : [];
      els.smCapList.replaceChildren();
      if (packs.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mcp-settings-hint';
        empty.textContent = nav('coordinatorPackNone');
        els.smCapList.appendChild(empty);
        return;
      }
      packs.forEach((pack, idx) => {
        const row = document.createElement('div');
        row.className = 'sm-cap-item';

        const main = document.createElement('label');
        main.className = 'sm-cap-item-main';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = pack.enabled !== false;
        cb.addEventListener('change', () => {
          pack.enabled = cb.checked;
        });
        const meta = document.createElement('div');
        meta.className = 'sm-cap-item-meta';
        const repoSpan = document.createElement('span');
        repoSpan.className = 'sm-cap-item-repo';
        repoSpan.textContent = pack.repo || pack.name || 'unknown';
        const refSpan = document.createElement('span');
        refSpan.className = 'sm-cap-item-ref';
        refSpan.textContent = nav('coordinatorPackPath', pack.ref || 'main', `.hub-capabilities/${pack.id || ''}`);
        meta.appendChild(repoSpan);
        meta.appendChild(refSpan);
        main.appendChild(cb);
        main.appendChild(meta);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'btn-ghost-sm';
        rmBtn.textContent = nav('coordinatorRemove');
        rmBtn.addEventListener('click', () => {
          draft.capabilityPacks.splice(idx, 1);
          renderSuperMasterCapabilityPacks();
        });

        row.appendChild(main);
        row.appendChild(rmBtn);
        els.smCapList.appendChild(row);
      });
    }

    function addCapabilityPackToDraft(rawRepo, rawRef) {
      const repo = window.HubGitRepoInput.normalizeGithub(rawRepo);
      const ref = String(rawRef || '').trim() || 'main';
      if (!repo) {
        if (els.smPolicyError) {
          els.smPolicyError.textContent = nav('coordinatorPackInvalid');
          els.smPolicyError.classList.remove('hidden');
        }
        return false;
      }
      if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
      if (!smPanelState.draftPolicy) {
        smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
      }
      if (!Array.isArray(smPanelState.draftPolicy.capabilityPacks)) {
        smPanelState.draftPolicy.capabilityPacks = [];
      }
      if (smPanelState.draftPolicy.capabilityPacks.some((p) => String(p.repo || '').toLowerCase() === repo.toLowerCase())) {
        if (els.smPolicyStatus) els.smPolicyStatus.textContent = nav('coordinatorPackDuplicate', repo);
        return false;
      }
      if (smPanelState.draftPolicy.capabilityPacks.length >= 8) {
        if (els.smPolicyError) {
          els.smPolicyError.textContent = nav('coordinatorPackLimit');
          els.smPolicyError.classList.remove('hidden');
        }
        return false;
      }
      const id = repo.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
      const name = repo.split('/').pop() || repo;
      smPanelState.draftPolicy.capabilityPacks.push({
        id,
        name,
        repo,
        ref,
        enabled: true,
      });
      renderSuperMasterCapabilityPacks();
      return true;
    }

    const coordinatorModal = els.smPolicyModal;
    const leadSlots = Object.fromEntries(['host', 'scope', 'policy'].map((name) =>
      [name, document.getElementById(`lead-settings-${name}`)]));
    const coordinatorPhaseError = document.getElementById('coordinator-phase-error');
    const coordinatorHistoryError = document.getElementById('sm-history-error');
    const chiefHostSwitch = document.getElementById('sm-settings-host-switch');
    const chiefHostFeedback = document.getElementById('sm-settings-host-feedback');

    function coordinatorSettingsTitle(project) {
      const title = nav('brandingCoordinatorSettings', branding.displayRole(project ? 'lead' : 'chief'));
      return project ? `${title} · ${project.name}` : title;
    }

    function coordinatorActionLabel(key, fallback) {
      const copyKey = `coordinatorAction_${key}`;
      return window.SidebarI18n.has(copyKey) ? nav(copyKey) : fallback || key;
    }

    function chiefSettingsHostReady(host) {
      const runtimeMissing = host?.controlPlane?.sdkAvailable === false
        || host?.capabilities?.sdkAvailable === false
        || ['missing', 'unavailable', 'not-installed'].includes(host?.controlPlane?.sdkStatus);
      return Boolean(host?.online) && !['offline', 'unhealthy', 'failed', 'unreachable', 'error'].some((status) =>
        [host.health, host.status].includes(status))
        && (host.adapterType !== 'copilot-cli' || (!host.authDegraded && !runtimeMissing))
        && (host.adapterType !== 'dsh' || !runtimeMissing);
    }

    function renderSuperMasterHostSelect(session = getCoordinatorSettings()?.session) {
      const hosts = Array.isArray(state.hosts) ? state.hosts : [];
      const currentId = session?.hostId;
      const activeHost = hosts.find((host) => host.hostId === currentId);
      const candidates = [...hosts].sort((a, b) => Number(Boolean(chiefSettingsHostReady(b))) - Number(Boolean(chiefSettingsHostReady(a)))
        || (a.displayName || a.hostId).localeCompare(b.displayName || b.hostId));
      els.smSettingsHostSelect.replaceChildren(new Option(nav('coordinatorAutomatic'), ''), ...candidates.map((host) => {
        const ready = chiefSettingsHostReady(host);
        const workspaces = host.online ? host.workspaceTree || [] : [];
        const memory = host.loadSummary?.memoryPct;
        const option = new Option([
          host.displayName || host.hostId,
          nav(host.online ? 'online' : 'offline'),
          nav(ready ? 'coordinatorReady' : 'coordinatorNotReady'),
          nav(workspaces.some(({ git }) => git?.pushHealth === 'ok') ? 'coordinatorPushReady' : 'coordinatorPushUnverified'),
          nav(workspaces.some(({ git }) => git?.canCreatePr === true) ? 'coordinatorPrReady' : 'coordinatorPrUnverified'),
          nav(Number.isFinite(memory) ? 'coordinatorRam' : 'coordinatorRamUnknown', memory),
        ].join(' · '), host.hostId);
        option.title = hostTooltip(host);
        option.disabled = !ready;
        return option;
      }));
      els.smSettingsHostSelect.value = chiefSettingsHostReady(activeHost) ? currentId : '';
      els.smSettingsHostSelect.title = els.smSettingsHostSelect.selectedOptions[0]?.title || '';
      const warning = Boolean(currentId && !chiefSettingsHostReady(activeHost));
      els.smSettingsHostHint.dataset.state = warning ? 'warning' : '';
      if (currentId) {
        const badge = document.createElement('span');
        badge.className = 'project-host-badge';
        badge.dataset.tone = warning ? 'warning' : 'positive';
        badge.textContent = nav(warning ? 'coordinatorUnavailableHost' : 'coordinatorReady');
        els.smSettingsHostHint.replaceChildren(`${nav('coordinatorCurrentHost', activeHost?.displayName || currentId)} `, badge);
      } else {
        els.smSettingsHostHint.textContent = nav('coordinatorNoBinding');
      }
      els.smSettingsHostHint.title = activeHost ? hostTooltip(activeHost) : (currentId || '');
    }

    function setCoordinatorPhaseButtons(enabled) {
      for (const button of [els.smResetBtn, els.smRolloverBtn]) button.disabled = !enabled;
    }

    function showCoordinatorError(element, message) {
      element.textContent = message;
      element.classList.toggle('hidden', !message);
    }

    function renderPhaseHistory(phases) {
      els.smHistorySelect.replaceChildren(new Option(`${nav('coordinatorHistory')}…`, ''));
      for (const phase of phases) {
        const date = new Date(phase.archivedAt || phase.createdAt);
        const time = Number.isFinite(date.getTime()) ? date.toLocaleString(window.SidebarI18n.getLanguage()) : '';
        els.smHistorySelect.add(new Option([phase.current ? nav('coordinatorCurrentPhase') : '', time, phase.title]
          .filter(Boolean).join(' · ') || phase.sessionId, phase.sessionId));
      }
      els.smHistorySelect.disabled = !phases.length;
    }

    function openCoordinatorSettings(context) {
      setCoordinatorSettings(context);
      coordinatorModal.dataset.scope = context.project ? 'lead' : 'chief';
      const heading = document.getElementById('sm-policy-modal-title');
      heading.textContent = coordinatorSettingsTitle(context.project);
      for (const [attribute, property] of [['copy', 'textContent'], ['label', 'ariaLabel'], ['placeholder', 'placeholder']]) {
        for (const node of coordinatorModal.querySelectorAll(`[data-settings-${attribute}]`)) {
          node[property] = nav(node.getAttribute(`data-settings-${attribute}`));
        }
      }
      for (const node of coordinatorModal.querySelectorAll('[data-chief-settings]')) node.classList.toggle('hidden', !!context.project);
      for (const [key, slot] of Object.entries(leadSlots)) {
        slot.classList.toggle('hidden', !context.project);
        slot.replaceChildren(...(context.panels?.[key] ? [context.panels[key]] : []));
      }
      els.smResetConfirm.classList.add('hidden');
      els.smResetCarryCheckbox.checked = true;
      showCoordinatorError(coordinatorPhaseError, '');
      showCoordinatorError(coordinatorHistoryError, '');
      setCoordinatorPhaseButtons(Boolean(context.session && !context.session.archivedAt));
      renderPhaseHistory([]);
      coordinatorModal.classList.remove('hidden');
      if (!coordinatorModal.open) coordinatorModal.showModal();
      coordinatorModal.querySelector('.sm-modal-body').scrollTop = 0;
      heading.focus({ preventScroll: true });
    }

    function openLeadSettings(project, panels) {
      const session = !project.archived && project.coordinatorSessionId
        ? state.sessions.find((item) => item.sessionId === project.coordinatorSessionId)
          || { sessionId: project.coordinatorSessionId, projectId: project.projectId } : null;
      const context = { project, panels, session };
      openCoordinatorSettings(context);
      void api(`/api/projects/${encodeURIComponent(project.projectId)}/phases`).then(({ phases }) => {
        if (getCoordinatorSettings() === context) renderPhaseHistory(phases);
      }).catch((error) => {
        if (getCoordinatorSettings() === context) showCoordinatorError(coordinatorHistoryError, `${nav('coordinatorHistoryFailed')} ${error.message}`);
      });
      return () => { if (getCoordinatorSettings() === context) closeSuperMasterPolicyModal(); };
    }

    const smMemorySection = document.getElementById('sm-memory-section');
    let smMemory;
    let smMemoryLanguage;

    async function openSuperMasterPolicyModal() {
      const context = { session: getActiveSession() };
      openCoordinatorSettings(context);
      showCoordinatorError(els.smPolicyError, '');
      els.smPolicyStatus.textContent = '';
      showCoordinatorError(chiefHostFeedback, '');
      renderSuperMasterHostSelect();
      renderPhaseHistory(state.sessions.filter((item) => item.isSuperMaster && !item.hidden && item.archivedAt
        && !['super_master_verifier', 'super_master_lead_triage'].includes(item.sessionRole))
        .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt) || a.sessionId.localeCompare(b.sessionId)));
      window.HubProjects?.renderManaged(document.getElementById('chief-managed-projects'), closeSuperMasterPolicyModal);
      const language = window.SidebarI18n.getLanguage();
      if (smMemoryLanguage !== language) {
        smMemorySection.querySelector('.coordinator-memory-content')?.remove();
        const panel = document.createElement('div');
        panel.className = 'coordinator-memory-content';
        smMemorySection.append(panel);
        smMemory = window.HubMemory?.mount(panel, { api, canReview: () => state.member?.role === 'owner' });
        smMemoryLanguage = language;
      }
      void smMemory?.load();
      els.smPolicySaveBtn.disabled = true;
      smPanelState.draftPolicy = structuredClone(smPanelState.policy);
      renderSuperMasterPolicyForm();
      renderSuperMasterCapabilityPacks();
      try {
        const data = await api('/api/super-master/policy');
        if (getCoordinatorSettings() !== context) return;
        if (data && data.policy) {
          smPanelState.policy = data.policy;
          smPanelState.activeGuardCount = Number(data.activeGuardCount || 0);
          if (Array.isArray(data.actions) && data.actions.length > 0) {
            smPanelState.policyActions = data.actions;
          }
        }
        els.smPolicySaveBtn.disabled = false;
      } catch (error) {
        if (getCoordinatorSettings() !== context) return;
        showCoordinatorError(els.smPolicyError, nav('coordinatorReadPolicyFailed', error.message));
      }
      smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
      renderSuperMasterPolicyForm();
      renderSuperMasterCapabilityPacks();
      renderSuperMasterTopbarBadges();
      void renderToolkitCatalog(els.smCapPresets, (toolkits) => {
        for (const toolkit of toolkits) {
          if (!/^[\w.-]+\/[\w.-]+$/.test(toolkit.repo)) continue;
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn-ghost-sm';
          button.textContent = nav('coordinatorPackPreset', toolkit.name);
          button.addEventListener('click', () => addCapabilityPackToDraft(toolkit.repo, toolkit.ref || 'main'));
          els.smCapPresets.append(button);
        }
      });
    }

    function closeSuperMasterPolicyModal() {
      if (!coordinatorModal.open) return;
      setCoordinatorSettings(null);
      coordinatorModal.close();
      coordinatorModal.classList.add('hidden');
      for (const slot of Object.values(leadSlots)) slot.replaceChildren();
      setCoordinatorPhaseButtons(true);
    }

    async function saveSuperMasterPolicyDraft() {
      if (!smPanelState.draftPolicy) return;
      if (els.smPolicyError) els.smPolicyError.classList.add('hidden');
      if (els.smPolicySaveBtn) els.smPolicySaveBtn.disabled = true;
      if (els.smPolicyStatus) els.smPolicyStatus.textContent = nav('coordinatorSaving');
      try {
        const data = await api('/api/super-master/policy', {
          method: 'PUT',
          body: JSON.stringify({
            reasoningEffort: (smPanelState.policy && smPanelState.policy.reasoningEffort) || smPanelState.draftPolicy.reasoningEffort || 'high',
            localEditPolicy: smPanelState.draftPolicy.localEditPolicy || 'orchestrate_only',
            delegationMode: smPanelState.draftPolicy.delegationMode || 'strict',
            verificationMode: smPanelState.draftPolicy.verificationMode || 'strict',
            actionRules: smPanelState.draftPolicy.actionRules || {},
            customGuards: smPanelState.draftPolicy.customGuards || [],
            capabilityPacks: smPanelState.draftPolicy.capabilityPacks || [],
          }),
        });
        if (data && data.policy) {
          smPanelState.policy = data.policy;
          smPanelState.draftPolicy = JSON.parse(JSON.stringify(data.policy));
          smPanelState.activeGuardCount = Number(data.activeGuardCount || 0);
        }
        renderSuperMasterPolicyForm();
        renderSuperMasterCapabilityPacks();
        renderSuperMasterTopbarBadges();
        if (els.smPolicyStatus) {
          els.smPolicyStatus.textContent = nav('coordinatorSaved');
        }
      } catch (err) {
        if (els.smPolicyError) {
          els.smPolicyError.textContent = err.message;
          els.smPolicyError.classList.remove('hidden');
        }
        if (els.smPolicyStatus) els.smPolicyStatus.textContent = '';
      } finally {
        if (els.smPolicySaveBtn) els.smPolicySaveBtn.disabled = false;
      }
    }

    function bindSuperMasterBehaviorSelect(el, key, fallback) {
      if (!el) return;
      el.addEventListener('change', () => {
        if (!smPanelState.draftPolicy) {
          smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
        }
        smPanelState.draftPolicy[key] = String(el.value || fallback).trim();
      });
    }

    function bindEvents() {
      if (els.smLedgerBtn) els.smLedgerBtn.addEventListener('click', () => { openSuperMasterLedgerModal(); });
      if (els.smLedgerRefreshBtn) els.smLedgerRefreshBtn.addEventListener('click', () => {
        if (smPanelState.issueLedger?.active) smPanelState.issueLedger.refresh();
        else loadSuperMasterPanelState();
      });
      if (els.smLedgerClose) els.smLedgerClose.addEventListener('click', () => closeSuperMasterLedgerModal());
      if (els.smLedgerModal) {
        els.smLedgerModal.addEventListener('click', (e) => {
          if (e.target === els.smLedgerModal) closeSuperMasterLedgerModal();
        });
        els.smLedgerModal.addEventListener('keydown', (e) => {
          if (e.key !== 'Escape' || e.defaultPrevented) return;
          e.preventDefault();
          closeSuperMasterLedgerModal();
        });
      }

      if (els.smPolicyBtn) els.smPolicyBtn.addEventListener('click', () => { openSuperMasterPolicyModal(); });
      if (els.smPolicyClose) els.smPolicyClose.addEventListener('click', closeSuperMasterPolicyModal);
      coordinatorModal.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeSuperMasterPolicyModal();
      });
      chiefHostSwitch.addEventListener('click', async () => {
        const context = getCoordinatorSettings();
        const hostId = els.smSettingsHostSelect.value;
        chiefHostSwitch.disabled = true;
        showCoordinatorError(chiefHostFeedback, '');
        try {
          const { session } = await api('/api/sessions', {
            method: 'POST', body: JSON.stringify({ isSuperMaster: true, sessionRole: 'super_master', title: 'Super Master', hostId }),
          });
          rememberSuperMasterTransition(session);
          state.superMasterHostId = session.hostId;
          if (getCoordinatorSettings() === context) {
            if (state.activeSessionId !== session.sessionId || context.session.hostId !== session.hostId) await selectSession(session.sessionId);
            if (getCoordinatorSettings() !== context) return;
            context.session = session;
            renderSuperMasterHostSelect(session);
            showCoordinatorError(chiefHostFeedback, nav('coordinatorHostSwitched'));
          }
        } catch (error) {
          if (getCoordinatorSettings() === context) showCoordinatorError(chiefHostFeedback, error.message);
        } finally {
          chiefHostSwitch.disabled = false;
        }
      });
      if (els.smPolicyCustomAddBtn) {
        els.smPolicyCustomAddBtn.addEventListener('click', () => {
          const val = String((els.smPolicyCustomInput && els.smPolicyCustomInput.value) || '').trim();
          if (!val) return;
          if (!smPanelState.draftPolicy) {
            smPanelState.draftPolicy = JSON.parse(JSON.stringify(smPanelState.policy));
          }
          if (!Array.isArray(smPanelState.draftPolicy.customGuards)) {
            smPanelState.draftPolicy.customGuards = [];
          }
          if (smPanelState.draftPolicy.customGuards.length >= 20) return;
          if (!smPanelState.draftPolicy.customGuards.includes(val)) {
            smPanelState.draftPolicy.customGuards.push(val);
          }
          if (els.smPolicyCustomInput) els.smPolicyCustomInput.value = '';
          renderSuperMasterPolicyForm();
        });
      }
      bindSuperMasterBehaviorSelect(els.smBehaviorLocalEditSelect, 'localEditPolicy', 'orchestrate_only');
      bindSuperMasterBehaviorSelect(els.smBehaviorDelegationSelect, 'delegationMode', 'strict');
      bindSuperMasterBehaviorSelect(els.smBehaviorVerificationSelect, 'verificationMode', 'strict');

      if (els.smPolicyResetBtn) {
        els.smPolicyResetBtn.addEventListener('click', () => {
          const actionRules = {};
          for (const def of smPanelState.policyActions) actionRules[def.key] = 'allow';
          const existingPacks = (smPanelState.draftPolicy && Array.isArray(smPanelState.draftPolicy.capabilityPacks))
            ? smPanelState.draftPolicy.capabilityPacks
            : [];
          smPanelState.draftPolicy = {
            version: 1,
            defaultDecision: 'allow',
            reasoningEffort: (smPanelState.policy && smPanelState.policy.reasoningEffort) || 'high',
            localEditPolicy: 'orchestrate_only',
            delegationMode: 'strict',
            verificationMode: 'strict',
            actionRules,
            customGuards: [],
            capabilityPacks: existingPacks,
          };
          renderSuperMasterPolicyForm();
          if (els.smPolicyStatus) els.smPolicyStatus.textContent = nav('coordinatorDefaultsStaged');
        });
      }
      if (els.smSettingsHostSelect) {
        els.smSettingsHostSelect.addEventListener('change', () => {
          els.smSettingsHostSelect.title = els.smSettingsHostSelect.selectedOptions[0]?.title || '';
        });
      }
      if (els.smCapAddBtn) {
        els.smCapAddBtn.addEventListener('click', () => {
          const ok = addCapabilityPackToDraft(
            els.smCapRepoInput ? els.smCapRepoInput.value : '',
            els.smCapRefInput ? els.smCapRefInput.value : 'main',
          );
          if (ok && els.smCapRepoInput) els.smCapRepoInput.value = '';
        });
      }
      if (els.smPolicySaveBtn) {
        els.smPolicySaveBtn.addEventListener('click', () => { saveSuperMasterPolicyDraft(); });
      }
      els.smRolloverBtn.addEventListener('click', () => { void runCoordinatorPhase('rollover'); });
      els.smResetBtn.addEventListener('click', () => {
        const sessionId = getCoordinatorSettings()?.session?.sessionId;
        if (!sessionId) return;
        els.smResetCarryCheckbox.checked = true;
        const queuedCount = countCoordinatorQueuedTurns(sessionId);
        els.smResetCarryLabelText.textContent = queuedCount > 0 ? nav('coordinatorCarryCount', queuedCount) : nav('coordinatorCarry');
        showCoordinatorError(coordinatorPhaseError, '');
        els.smResetConfirm.classList.remove('hidden');
      });
      if (els.smResetCancelBtn) {
        els.smResetCancelBtn.addEventListener('click', () => {
          if (els.smResetConfirm) els.smResetConfirm.classList.add('hidden');
        });
      }
      if (els.smResetConfirmBtn) {
        els.smResetConfirmBtn.addEventListener('click', () => { void runCoordinatorPhase('reset'); });
      }
      els.smInlineResetCancel.addEventListener('click', () => els.smInlineResetDialog.close());
      els.smInlineResetDialog.addEventListener('cancel', (event) => {
        if (els.smInlineResetConfirm.disabled) event.preventDefault();
      });
      els.smInlineResetConfirm.addEventListener('click', async () => {
        const active = getActiveSession();
        if (!active?.isSuperMaster || active.archivedAt || active.sessionId !== els.smInlineResetDialog.dataset.sessionId) {
          els.smInlineResetError.textContent = '当前会话已切换或归档，请关闭后重试。';
          els.smInlineResetError.classList.remove('hidden');
          return;
        }
        els.smInlineResetConfirm.disabled = true;
        els.smInlineResetCancel.disabled = true;
        els.smInlineResetCarry.disabled = true;
        try {
          const done = await resetSuperMasterSession({
            carryQueue: els.smInlineResetCarry.checked,
            errorTarget: els.smInlineResetError,
          });
          if (done) els.smInlineResetDialog.close();
        } finally {
          els.smInlineResetConfirm.disabled = false;
          els.smInlineResetCancel.disabled = false;
          els.smInlineResetCarry.disabled = false;
        }
      });
      if (els.smHistorySelect) {
        els.smHistorySelect.addEventListener('change', async () => {
          const id = els.smHistorySelect.value;
          if (!id) return;
          showCoordinatorError(coordinatorHistoryError, '');
          try {
            await selectSession(id);
            closeSuperMasterPolicyModal();
          } catch (error) {
            showCoordinatorError(coordinatorHistoryError, error.message);
          }
        });
      }
    }

    return {
      coordinatorPhaseError,
      renderSuperMasterPolicyForm,
      renderSuperMasterCapabilityPacks,
      addCapabilityPackToDraft,
      coordinatorSettingsTitle,
      coordinatorActionLabel,
      chiefSettingsHostReady,
      renderSuperMasterHostSelect,
      setCoordinatorPhaseButtons,
      showCoordinatorError,
      renderPhaseHistory,
      openCoordinatorSettings,
      openLeadSettings,
      openSuperMasterPolicyModal,
      closeSuperMasterPolicyModal,
      saveSuperMasterPolicyDraft,
      bindSuperMasterBehaviorSelect,
      bindEvents,
    };
  }

  window.HubSuperMasterPolicyUI = {
    create: createSuperMasterPolicyUI,
  };
})();

(() => {
  'use strict';

  function createAdminConsole(deps) {
    const {
      state,
      els,
      api,
      roleLabel,
      loadHosts,
      renderCopilotQuota,
      hostUpdateVersionLabels,
      hasDshThinShell,
      openBrandingEditor,
      toggleSidebar,
      hostTooltip,
      getGithubAuth,
      destroyGithubAuth,
    } = deps;

    let azureAuthPanel = null;
    let copilotAuthSettings = null;
    let currentInstallCommands = null;
    let onelineWired = false;

    async function loadAdminOverview() {
      els.adminError.classList.add('hidden');
      const data = await api('/api/auth/admin/overview');
      const members = data.members || [];
      const passkeys = data.passkeys || [];
      const memberMap = new Map(members.map((m) => [m.memberId, m]));

      const prevSelected = els.adminMemberSelect.value;
      els.adminMemberSelect.textContent = '';
      for (const m of members) {
        const opt = document.createElement('option');
        opt.value = m.memberId;
        opt.textContent = `${m.displayName} (${roleLabel(m.role)})`;
        els.adminMemberSelect.appendChild(opt);
      }
      if (prevSelected && members.some((m) => m.memberId === prevSelected)) {
        els.adminMemberSelect.value = prevSelected;
      } else if (members.some((m) => m.memberId === 'wife')) {
        els.adminMemberSelect.value = 'wife';
      }

      els.adminPasskeyList.textContent = '';
      if (passkeys.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'qr-meta';
        empty.textContent = '暂无已绑定设备，请生成二维码让家人手机扫码绑定。';
        els.adminPasskeyList.appendChild(empty);
        return;
      }
      for (const pk of passkeys) {
        const m = memberMap.get(pk.memberId);
        const row = document.createElement('div');
        row.className = 'passkey-item';

        const info = document.createElement('div');
        info.className = 'passkey-item-info';
        const title = document.createElement('div');
        title.className = 'passkey-item-title';
        title.textContent = `${m ? m.displayName : pk.memberId} · ${pk.deviceLabel || '未命名设备'}`;
        const sub = document.createElement('div');
        sub.className = 'passkey-item-sub';
        sub.textContent = `最近使用：${new Date(pk.lastUsedAt || pk.createdAt).toLocaleString('zh-CN')}`;
        info.appendChild(title);
        info.appendChild(sub);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-ghost';
        delBtn.textContent = '吊销';
        delBtn.addEventListener('click', async () => {
          try {
            await api(`/api/auth/passkeys/${encodeURIComponent(pk.credentialId)}`, { method: 'DELETE' });
            await loadAdminOverview();
          } catch (err) {
            els.adminError.textContent = err.message;
            els.adminError.classList.remove('hidden');
          }
        });

        row.appendChild(info);
        row.appendChild(delBtn);
        els.adminPasskeyList.appendChild(row);
      }
    }

    function stopQrCountdown() {
      if (state.qrCountdownTimer) {
        clearInterval(state.qrCountdownTimer);
        state.qrCountdownTimer = null;
      }
    }

    function startQrCountdown(expiresAt, displayName) {
      stopQrCountdown();
      const update = () => {
        const leftSec = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
        if (leftSec <= 0) {
          els.adminQrMeta.textContent = '二维码已过期，请重新生成。';
          stopQrCountdown();
          return;
        }
        const mm = String(Math.floor(leftSec / 60)).padStart(2, '0');
        const ss = String(leftSec % 60).padStart(2, '0');
        els.adminQrMeta.textContent = `请「${displayName}」用手机自带「相机」扫码绑定（微信/支付宝不行）· 剩余 ${mm}:${ss}`;
      };
      update();
      state.qrCountdownTimer = setInterval(update, 1000);
    }

    function switchAdminTab(tab) {
      const isOwner = Boolean(state.member && state.member.role === 'owner');
      const resolved = !isOwner ? 'appearance' : (['appearance', 'agents', 'auth', 'passkeys'].includes(tab) ? tab : 'appearance');
      const tabs = [
        ['appearance', els.tabBtnAppearance, els.tabPanelAppearance],
        ['agents', els.tabBtnAgents, els.tabPanelAgents],
        ['auth', els.tabBtnAuth, els.tabPanelAuth],
        ['passkeys', els.tabBtnPasskeys, els.tabPanelPasskeys],
      ];
      for (const [key, btn, panel] of tabs) {
        const active = key === resolved;
        if (btn) {
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-selected', String(active));
        }
        if (panel) {
          panel.classList.toggle('hidden', !active);
        }
      }
    }

    function switchAdminAuthSubtab(subtab) {
      const resolved = ['copilot', 'github', 'azure', 'vault'].includes(subtab) ? subtab : 'copilot';
      for (const btn of els.adminAuthSubtabs?.querySelectorAll('[data-auth-subtab]') || []) {
        const active = btn.dataset.authSubtab === resolved;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
      els.authPaneCopilot?.classList.toggle('hidden', resolved !== 'copilot');
      els.authPaneGithub?.classList.toggle('hidden', resolved !== 'github');
      els.authPaneAzure?.classList.toggle('hidden', resolved !== 'azure');
      els.authPaneVault?.classList.toggle('hidden', resolved !== 'vault');
      if (resolved === 'vault') window.CapabilityVaultUi?.refresh?.();
    }

    function getOnelineEls() {
      const box = els.agentTokenBox;
      return {
        section: els.agentOnelineSection || box?.querySelector?.('#agent-oneline-section') || null,
        tabLinux: els.agentOnelineTabLinux || box?.querySelector?.('#agent-oneline-tab-linux') || null,
        tabWindows: els.agentOnelineTabWindows || box?.querySelector?.('#agent-oneline-tab-windows') || null,
        cmd: els.agentOnelineCmd || box?.querySelector?.('#agent-oneline-cmd') || null,
        copyBtn: els.agentCopyOnelineBtn || box?.querySelector?.('#agent-copy-oneline-btn') || null,
      };
    }

    function selectOnelineOs(os) {
      const { tabLinux, tabWindows, cmd } = getOnelineEls();
      const hasLinux = Boolean(currentInstallCommands?.linux);
      const hasWindows = Boolean(currentInstallCommands?.windows);
      let resolved = os === 'windows' ? 'windows' : 'linux';
      if (resolved === 'windows' && !hasWindows && hasLinux) resolved = 'linux';
      if (resolved === 'linux' && !hasLinux && hasWindows) resolved = 'windows';
      if (tabLinux) {
        const active = resolved === 'linux';
        tabLinux.classList.toggle('active', active);
        tabLinux.setAttribute('aria-selected', String(active));
      }
      if (tabWindows) {
        const active = resolved === 'windows';
        tabWindows.classList.toggle('active', active);
        tabWindows.setAttribute('aria-selected', String(active));
      }
      if (cmd) {
        cmd.textContent = (currentInstallCommands && currentInstallCommands[resolved]) || '';
      }
    }

    function ensureOnelineHandlers() {
      if (onelineWired) return;
      const { tabLinux, tabWindows, cmd, copyBtn } = getOnelineEls();
      if (!tabLinux && !tabWindows && !copyBtn) return;
      onelineWired = true;
      if (tabLinux) tabLinux.addEventListener('click', () => selectOnelineOs('linux'));
      if (tabWindows) tabWindows.addEventListener('click', () => selectOnelineOs('windows'));
      if (copyBtn) {
        copyBtn.addEventListener('click', async () => {
          const text = (cmd && cmd.textContent) || '';
          if (!text) return;
          try {
            await navigator.clipboard.writeText(text);
            copyBtn.textContent = '已复制 ✓';
            setTimeout(() => {
              copyBtn.textContent = '复制命令';
            }, 2000);
          } catch {
            if (els.adminError) {
              els.adminError.textContent = '复制失败，请手动选中上方命令复制。';
              els.adminError.classList.remove('hidden');
            }
          }
        });
      }
    }

    function showAgentTokenBox(title, setupCommand, agentPrompt = '', installCommands = null) {
      ensureOnelineHandlers();
      const { section } = getOnelineEls();
      const hasInstall = Boolean(installCommands && (installCommands.linux || installCommands.windows));
      currentInstallCommands = hasInstall ? installCommands : null;
      if (section) {
        section.classList.toggle('hidden', !hasInstall);
        if (hasInstall) {
          const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
          selectOnelineOs(/Windows/i.test(ua) ? 'windows' : 'linux');
        }
      }
      els.agentTokenTitle.textContent = title;
      if (els.agentPromptCmd) {
        els.agentPromptCmd.textContent = agentPrompt || setupCommand;
      }
      els.agentSetupCmd.textContent = setupCommand;
      els.agentTokenBox.classList.remove('hidden');
    }

    ensureOnelineHandlers();

    async function loadAdminAgents() {
      els.adminError.classList.add('hidden');
      const data = await api('/api/agents/manage');
      if (els.agentOnboardingLink) {
        const url = typeof data.onboardingDocUrl === 'string' && /^https:\/\//i.test(data.onboardingDocUrl)
          ? data.onboardingDocUrl : '';
        if (url) els.agentOnboardingLink.href = url;
        else els.agentOnboardingLink.removeAttribute('href');
        els.agentOnboardingLink.classList.toggle('hidden', !url);
      }
      const agents = data.agents || [];
      const members = data.members || [];
      const memberMap = new Map(members.map((m) => [m.memberId, m]));

      // Populate member permission checkboxes (non-owner members)
      els.agentMembersChecks.textContent = '';
      for (const m of members.filter((x) => x.role !== 'owner')) {
        const label = document.createElement('label');
        label.className = 'member-check-chip';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = m.memberId;
        cb.checked = true;
        const text = document.createElement('span');
        text.textContent = `${m.displayName} (${roleLabel(m.role)})`;
        label.appendChild(cb);
        label.appendChild(text);
        els.agentMembersChecks.appendChild(label);
      }

      els.adminAgentList.textContent = '';
      if (agents.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'qr-meta';
        empty.textContent = '暂无已注册 Agent 节点，请在上方添加一个（例如：家里 DSH 助手）。';
        els.adminAgentList.appendChild(empty);
        return;
      }

      for (const ag of agents) {
        const row = document.createElement('div');
        row.className = 'passkey-item';

        const info = document.createElement('div');
        info.className = 'passkey-item-info';

        const title = document.createElement('div');
        title.className = 'passkey-item-title';
        const dot = document.createElement('span');
        dot.className = `status-dot ${ag.online ? 'online' : 'offline'}`;
        dot.style.display = 'inline-block';
        dot.style.marginRight = '6px';
        title.appendChild(dot);
        title.appendChild(document.createTextNode(`${ag.displayName} (${ag.agentId})`));
        if (ag.updateAvailable) {
          const badge = document.createElement('span');
          badge.className = 'update-badge';
          badge.textContent = '需更新';
          title.appendChild(badge);
        }

        const formatAllowedNames = (allowedList) => ((allowedList || []).includes('*')
          ? '全部成员'
          : (allowedList || [])
            .map((id) => (memberMap.get(id) ? memberMap.get(id).displayName : id))
            .join('、') || '仅管理员');

        const sub = document.createElement('div');
        sub.className = 'passkey-item-sub';
        const hbText = ag.lastSeenAt
          ? `最近心跳 ${new Date(ag.lastSeenAt).toLocaleTimeString('zh-CN')}`
          : '尚未连线';
        const renderSubText = (allowedList) => {
          const adapterDisplay = window.CloudAgentUi ? window.CloudAgentUi.formatAdapterLabel(ag) : ag.adapterType;
          const parts = [
            adapterDisplay,
            ...(ag.adapterLabel && ag.adapterType && adapterDisplay !== ag.adapterType ? [ag.adapterType] : []),
            ...(ag.capabilities?.relayOnly || ag.relayOnly ? ['Relay'] : []),
            ...(ag.version ? [`v${ag.version}`] : []),
            ag.online ? '在线' : '离线',
            ...(ag.machine ? [`物理机 ${ag.machine}`] : []),
            ...(ag.startedAt ? [`启动于 ${new Date(ag.startedAt).toLocaleString('zh-CN')}`] : []),
            hbText,
            `可用：${formatAllowedNames(allowedList)}`,
          ];
          sub.textContent = parts.join(' · ');
        };
        renderSubText(ag.allowedMembers);

        info.appendChild(title);
        info.appendChild(sub);
        window.HostLoadUi?.appendSettingsTelemetry(info, ag, { language: window.SidebarI18n?.getLanguage() || 'zh-CN' });
        row.appendChild(info);

        if (ag.managed) {
          const actions = document.createElement('div');
          actions.className = 'agent-actions';

          const rotBtn = document.createElement('button');
          rotBtn.type = 'button';
          rotBtn.className = 'btn-ghost';
          rotBtn.textContent = '轮换Token';
          rotBtn.addEventListener('click', async () => {
            els.adminError.classList.add('hidden');
            try {
              const res = await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}/rotate-token`, {
                method: 'POST',
              });
              showAgentTokenBox(`已轮换「${ag.displayName}」的 Token（直接复制给 Agent）`, res.setupCommand, res.agentPrompt, res.installCommands || null);
            } catch (err) {
              els.adminError.textContent = err.message;
              els.adminError.classList.remove('hidden');
            }
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-ghost';
          delBtn.textContent = '删除';
          delBtn.addEventListener('click', async () => {
            if (delBtn.dataset.confirmDelete !== '1') {
              delBtn.dataset.confirmDelete = '1';
              delBtn.textContent = '确认删除';
              return;
            }
            els.adminError.classList.add('hidden');
            try {
              await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, { method: 'DELETE' });
              await Promise.all([loadAdminAgents(), loadHosts()]);
            } catch (err) {
              delBtn.dataset.confirmDelete = '';
              delBtn.textContent = '删除';
              els.adminError.textContent = err.message;
              els.adminError.classList.remove('hidden');
            }
          });

          actions.appendChild(rotBtn);
          actions.appendChild(delBtn);
          row.appendChild(actions);
          window.CloudAgentUi?.mountAdminEditAction({
            agent: ag,
            actionsEl: actions,
            listRowEl: row,
            api,
            onSaved: () => Promise.all([loadAdminAgents(), loadHosts()]),
            onError: (msg) => { els.adminError.textContent = msg; els.adminError.classList.remove('hidden'); },
          });
        }

        els.adminAgentList.appendChild(row);

        const pruneDetails = window.HubHostPruneUI?.createHostPruneDetails?.(ag, { api });
        if (pruneDetails) els.adminAgentList.appendChild(pruneDetails);

        if (ag.updateAvailable) {
          const updDetails = document.createElement('details');
          updDetails.className = 'ws-acl-details update-guide-details';
          const updSummary = document.createElement('summary');
          const { summary } = hostUpdateVersionLabels(ag);
          updSummary.textContent = ag.adapterType === 'dsh'
            ? `宿主机需更新 DSH 插件（${summary}）`
            : (ag.adapterType === 'copilot-cli'
              ? `宿主机需更新 Copilot Worker（${summary}）`
              : `宿主机节点需更新（${summary}）`);
          updDetails.appendChild(updSummary);

          const steps = document.createElement('ol');
          steps.className = 'update-guide-list';
          const origin = window.location.origin;
          const dshTgzName = ag.recommendedVersion
            ? `dsh-web-agent-hub-${ag.recommendedVersion}.tgz`
            : 'dsh-web-agent-hub-latest.tgz';
          const dshThinShell = hasDshThinShell(ag);
          const copilotHttpManaged = Boolean(ag.updateStatus && ag.updateStatus.managed && ag.updateStatus.mode === 'http');
          const stepItems = ag.adapterType === 'dsh'
            ? (dshThinShell
              ? [
                { text: '已支持免重启自动热更（By-Turn Drain），等待自动更新或点「立即远程升级」即可。' },
              ]
              : [
                { text: '下载薄壳包并安装：', code: `curl -fsSL -o ${dshTgzName} ${origin}/releases/dsh-plugin/${dshTgzName} && dsh.cmd plugin --profile desktop add ${dshTgzName}` },
                { text: '确认无活跃对话后重启 DSH Desktop（之后免重启自动热更）。' },
              ])
            : (ag.adapterType === 'copilot-cli'
              ? (copilotHttpManaged
                ? [
                  { text: '已由 CDN 自动托管（By-Turn Drain），等待自动更新或点「立即远程升级」即可。' },
                ]
                : [
                  { text: '切换为 CDN 自动托管守护进程：', code: 'COPILOT_WORKER_UPDATE_MODE=http node adapters/copilot-worker/src/supervisor.mjs' },
                ])
              : [
                { text: '拉取最新发行包并重启对应节点进程。' },
              ]);
          for (const item of stepItems) {
            const li = document.createElement('li');
            li.appendChild(document.createTextNode(item.text));
            if (item.code) {
              const codeEl = document.createElement('code');
              codeEl.className = 'update-guide-code';
              codeEl.textContent = item.code;
              li.appendChild(codeEl);
            }
            steps.appendChild(li);
          }
          updDetails.appendChild(steps);
          els.adminAgentList.appendChild(updDetails);
        }

        // Per-member agent visibility & folder opt-out controls (grouped in a single collapsible details)
        const nonOwnerMembers = members.filter((x) => x.role !== 'owner');
        const wsList = Array.isArray(ag.workspaceTree) ? ag.workspaceTree : [];
        if (ag.managed && nonOwnerMembers.length > 0) {
          const permDetails = document.createElement('details');
          permDetails.className = 'ws-acl-details';
          const permSummary = document.createElement('summary');
          const hiddenCount = Object.values(ag.hiddenWorkspaces || {}).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
          permSummary.textContent = hiddenCount > 0 ? `成员与目录权限（已屏蔽 ${hiddenCount} 项目录）` : '成员与目录权限';
          permDetails.appendChild(permSummary);

          const aclBar = document.createElement('div');
          aclBar.className = 'agent-acl-bar';

          const aclLabel = document.createElement('div');
          aclLabel.className = 'agent-acl-label';
          aclLabel.textContent = '可见成员（勾选即允许该成员看到并使用此 Agent）：';
          aclBar.appendChild(aclLabel);

          const aclChecks = document.createElement('div');
          aclChecks.className = 'member-checks';

          const ownerChip = document.createElement('label');
          ownerChip.className = 'member-check-chip is-locked';
          const ownerCb = document.createElement('input');
          ownerCb.type = 'checkbox';
          ownerCb.checked = true;
          ownerCb.disabled = true;
          const ownerSpan = document.createElement('span');
          const ownerRec = memberMap.get('owner');
          ownerSpan.textContent = `${ownerRec ? ownerRec.displayName : '管理员'}（始终可见）`;
          ownerChip.appendChild(ownerCb);
          ownerChip.appendChild(ownerSpan);
          aclChecks.appendChild(ownerChip);

          const allowedSet = new Set(
            (ag.allowedMembers || []).includes('*')
              ? nonOwnerMembers.map((m) => m.memberId)
              : (ag.allowedMembers || []).filter((id) => id !== 'owner'),
          );

          for (const m of nonOwnerMembers) {
            const chip = document.createElement('label');
            chip.className = 'member-check-chip';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = allowedSet.has(m.memberId);
            cb.addEventListener('change', async () => {
              const prevChecked = !cb.checked;
              if (cb.checked) allowedSet.add(m.memberId);
              else allowedSet.delete(m.memberId);
              const nextAllowed = ['owner', ...Array.from(allowedSet)];
              els.adminError.classList.add('hidden');
              cb.disabled = true;
              try {
                await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ allowedMembers: nextAllowed }),
                });
                ag.allowedMembers = nextAllowed;
                renderSubText(nextAllowed);
                await loadHosts();
              } catch (err) {
                cb.checked = prevChecked;
                if (prevChecked) allowedSet.add(m.memberId);
                else allowedSet.delete(m.memberId);
                els.adminError.textContent = err.message;
                els.adminError.classList.remove('hidden');
              } finally {
                cb.disabled = false;
              }
            });
            const sp = document.createElement('span');
            sp.textContent = m.displayName;
            chip.appendChild(cb);
            chip.appendChild(sp);
            aclChecks.appendChild(chip);
          }

          aclBar.appendChild(aclChecks);
          permDetails.appendChild(aclBar);

          if (wsList.length > 0) {
            const currentHidden = JSON.parse(JSON.stringify(ag.hiddenWorkspaces || {}));
            for (const m of nonOwnerMembers) {
              const mWrap = document.createElement('div');
              mWrap.className = 'ws-acl-member';
              const mLabel = document.createElement('div');
              mLabel.className = 'field-label';
              mLabel.textContent = `对「${m.displayName}」隐藏以下目录：`;
              mWrap.appendChild(mLabel);

              const checks = document.createElement('div');
              checks.className = 'member-checks';
              const hiddenSet = new Set(Array.isArray(currentHidden[m.memberId]) ? currentHidden[m.memberId] : []);
              for (const ws of wsList) {
                const chip = document.createElement('label');
                chip.className = 'member-check-chip';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = hiddenSet.has(ws.workspaceId);
                cb.addEventListener('change', async () => {
                  if (cb.checked) hiddenSet.add(ws.workspaceId);
                  else hiddenSet.delete(ws.workspaceId);
                  currentHidden[m.memberId] = Array.from(hiddenSet);
                  els.adminError.classList.add('hidden');
                  try {
                    await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ hiddenWorkspaces: currentHidden }),
                    });
                    const total = Object.values(currentHidden).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
                    permSummary.textContent = total > 0 ? `成员与目录权限（已屏蔽 ${total} 项目录）` : '成员与目录权限';
                  } catch (err) {
                    els.adminError.textContent = err.message;
                    els.adminError.classList.remove('hidden');
                  }
                });
                const sp = document.createElement('span');
                sp.textContent = ws.title || ws.workspaceId;
                chip.appendChild(cb);
                chip.appendChild(sp);
                checks.appendChild(chip);
              }
              mWrap.appendChild(checks);
              permDetails.appendChild(mWrap);
            }
          }
          els.adminAgentList.appendChild(permDetails);
        }
      }
    }

    async function openAdminModal(options = {}) {
      const { tab = 'appearance', authSubtab = 'copilot', focusHostId = '' } = options || {};
      const isOwner = Boolean(state.member && state.member.role === 'owner');
      openBrandingEditor(isOwner);
      els.tabBtnAgents.classList.toggle('hidden', !isOwner);
      els.tabBtnAuth?.classList.toggle('hidden', !isOwner);
      els.tabBtnPasskeys.classList.toggle('hidden', !isOwner);
      els.adminError.classList.add('hidden');
      if (els.themeSelect) {
        els.themeSelect.value = state.theme;
      }
      switchAdminTab(tab);
      switchAdminAuthSubtab(authSubtab);
      els.adminModal.classList.remove('hidden');
      toggleSidebar(false);
      if (!isOwner) {
        azureAuthPanel?.destroy();
        destroyGithubAuth?.();
        copilotAuthSettings?.destroy();
        return;
      }
      if (!azureAuthPanel) {
        azureAuthPanel = new window.AzureAuthPanel({
          root: document.getElementById('azure-auth-panel'),
          api,
          isOwner: () => state.member?.role === 'owner',
          hostTooltip,
        });
      }
      if (!copilotAuthSettings && typeof window.CopilotAuthSettingsPanel === 'function') {
        copilotAuthSettings = new window.CopilotAuthSettingsPanel({
          root: document.getElementById('copilot-auth-panel'),
          api,
          isOwner: () => state.member?.role === 'owner',
          getHosts: () => state.hosts,
          refreshHosts: async () => { await loadHosts(); renderCopilotQuota(); },
          hostTooltip,
        });
      }
      try {
        await Promise.all([
          loadAdminAgents(),
          loadAdminOverview(),
          azureAuthPanel.load(),
          getGithubAuth().openPanel(),
          copilotAuthSettings?.load({ focusHostId }),
        ]);
      } catch (err) {
        els.adminError.textContent = err.message;
        els.adminError.classList.remove('hidden');
      }
    }

    function closeAdminModal() {
      stopQrCountdown();
      els.adminModal.classList.add('hidden');
    }

    function destroyAzureAuthPanel() {
      azureAuthPanel?.destroy();
      copilotAuthSettings?.destroy();
      copilotAuthSettings = null;
    }

    return {
      loadAdminOverview,
      stopQrCountdown,
      startQrCountdown,
      switchAdminTab,
      switchAdminAuthSubtab,
      showAgentTokenBox,
      loadAdminAgents,
      openAdminModal,
      closeAdminModal,
      destroyAzureAuthPanel,
    };
  }

  window.HubAdminConsole = {
    create: createAdminConsole,
  };
})();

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
      const resolved = !isOwner ? 'appearance' : (['appearance', 'agents', 'passkeys'].includes(tab) ? tab : 'appearance');
      const tabs = [
        ['appearance', els.tabBtnAppearance, els.tabPanelAppearance],
        ['agents', els.tabBtnAgents, els.tabPanelAgents],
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

    function showAgentTokenBox(title, setupCommand, agentPrompt = '') {
      els.agentTokenTitle.textContent = title;
      if (els.agentPromptCmd) {
        els.agentPromptCmd.textContent = agentPrompt || setupCommand;
      }
      els.agentSetupCmd.textContent = setupCommand;
      els.agentTokenBox.classList.remove('hidden');
    }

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
              showAgentTokenBox(`已轮换「${ag.displayName}」的 Token（直接复制给 Agent）`, res.setupCommand, res.agentPrompt);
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
            els.adminError.classList.add('hidden');
            try {
              await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, { method: 'DELETE' });
              await Promise.all([loadAdminAgents(), loadHosts()]);
            } catch (err) {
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

        if (ag.adapterType === 'copilot-cli' && ag.managed) {
          const acctSnap = ag.copilotAccounts || {};
          const known = Array.isArray(acctSnap.accounts) ? acctSnap.accounts : [];
          const cliActive = acctSnap.activeAccount || '';
          const curDefault = ag.defaultCopilotAccount || '';
          if (known.length > 0 || curDefault) {
            const acctBar = document.createElement('div');
            acctBar.className = 'ws-acl-bar copilot-host-account-bar';
            const acctLbl = document.createElement('label');
            acctLbl.className = 'ws-acl-label';
            acctLbl.textContent = '默认 Copilot 账号（新会话继承）：';
            const acctSel = document.createElement('select');
            acctSel.className = 'host-select copilot-host-account-select';
            acctSel.setAttribute('aria-label', `${ag.displayName} 默认 Copilot 账号`);
            const cliOpt = document.createElement('option');
            cliOpt.value = '';
            cliOpt.textContent = cliActive ? `跟随宿主 CLI 当前账号 (@${cliActive})` : '跟随宿主 CLI 当前账号';
            acctSel.appendChild(cliOpt);
            const seenLogins = new Set();
            for (const item of known) {
              if (!item?.login || seenLogins.has(item.login.toLowerCase())) continue;
              seenLogins.add(item.login.toLowerCase());
              const opt = document.createElement('option');
              opt.value = item.login;
              opt.textContent = `@${item.login}`;
              acctSel.appendChild(opt);
            }
            if (curDefault && !seenLogins.has(curDefault.toLowerCase())) {
              const curOpt = document.createElement('option');
              curOpt.value = curDefault;
              curOpt.textContent = `@${curDefault}`;
              acctSel.appendChild(curOpt);
            }
            acctSel.value = curDefault;
            acctSel.addEventListener('change', async () => {
              const prevVal = ag.defaultCopilotAccount || '';
              const nextVal = acctSel.value;
              acctSel.disabled = true;
              els.adminError.classList.add('hidden');
              try {
                await api(`/api/agents/manage/${encodeURIComponent(ag.agentId)}`, {
                  method: 'PATCH',
                  body: JSON.stringify({ defaultCopilotAccount: nextVal }),
                });
                ag.defaultCopilotAccount = nextVal;
                await loadHosts();
                renderCopilotQuota();
              } catch (err) {
                acctSel.value = prevVal;
                els.adminError.textContent = err.message;
                els.adminError.classList.remove('hidden');
              } finally {
                acctSel.disabled = false;
              }
            });
            acctBar.append(acctLbl, acctSel);
            els.adminAgentList.appendChild(acctBar);
          }
        }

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

        // Per-member agent visibility controls (inline checkboxes for existing managed nodes)
        const nonOwnerMembers = members.filter((x) => x.role !== 'owner');
        if (ag.managed && nonOwnerMembers.length > 0) {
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
          els.adminAgentList.appendChild(aclBar);
        }

        // Per-member folder opt-out controls (default all folders open; check to hide)
        const wsList = Array.isArray(ag.workspaceTree) ? ag.workspaceTree : [];
        if (ag.managed && nonOwnerMembers.length > 0 && wsList.length > 0) {
          const details = document.createElement('details');
          details.className = 'ws-acl-details';
          const summary = document.createElement('summary');
          const hiddenCount = Object.values(ag.hiddenWorkspaces || {}).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0);
          summary.textContent = hiddenCount > 0
            ? `目录屏蔽设置（已屏蔽 ${hiddenCount} 项，默认全开）`
            : '目录屏蔽设置（当前默认全开，可按成员屏蔽）';
          details.appendChild(summary);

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
                  summary.textContent = total > 0
                    ? `目录屏蔽设置（已屏蔽 ${total} 项，默认全开）`
                    : '目录屏蔽设置（当前默认全开，可按成员屏蔽）';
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
            details.appendChild(mWrap);
          }
          els.adminAgentList.appendChild(details);
        }
      }
    }

    async function openAdminModal() {
      const isOwner = Boolean(state.member && state.member.role === 'owner');
      openBrandingEditor(isOwner);
      els.tabBtnAgents.classList.toggle('hidden', !isOwner);
      els.adminAgentShortcuts.classList.toggle('hidden', !isOwner);
      els.tabBtnPasskeys.classList.toggle('hidden', !isOwner);
      els.adminError.classList.add('hidden');
      if (els.themeSelect) {
        els.themeSelect.value = state.theme;
      }
      switchAdminTab('appearance');
      els.adminModal.classList.remove('hidden');
      toggleSidebar(false);
      if (!isOwner) {
        azureAuthPanel?.destroy();
        destroyGithubAuth?.();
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
      try {
        await Promise.all([loadAdminAgents(), loadAdminOverview(), azureAuthPanel.load(), getGithubAuth().openPanel()]);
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
    }

    return {
      loadAdminOverview,
      stopQrCountdown,
      startQrCountdown,
      switchAdminTab,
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

(() => {
  'use strict';

  function createHostUpdateUI(deps) {
    const {
      state,
      els,
      nav,
      renderCopilotQuota,
      getActiveSession,
      renderActiveRole,
      renderRoomStatus,
      isRoomSession,
      getHostInfo,
      renderRoomContextBanner,
      renderRoomBatchBanner,
      renderSuperMasterReasoningPicker,
      isWorkOrderExecutionSession,
      hostActivityLabel,
      createNewSession,
      renderModels,
      getActiveCapabilities,
      isDraftRelayEnabled,
      renderSessions,
      refreshHostSwitcher,
      toggleSidebar,
    } = deps;

    function renderHosts() {
      const hosts = state.hosts;
      const onlineHosts = hosts.filter((h) => h.online);
      renderCopilotQuota();
      const activeSession = getActiveSession();
      renderActiveRole(state.gameRoom?.active ? null : activeSession);
      if (state.gameRoom && state.gameRoom.active) {
        if (els.hostUpdateBanner) els.hostUpdateBanner.classList.add('hidden');
        if (els.roomSubviewTabs) els.roomSubviewTabs.classList.add('hidden');
        if (els.relayModeBadge) els.relayModeBadge.classList.add('hidden');
        if (els.composerWrap) els.composerWrap.classList.add('hidden');
        if (els.composer) els.composer.classList.add('hidden');
        renderDevicesUpdateBadge();
        renderSessions();
        return;
      }
      if (isRoomSession(activeSession)) {
        const participants = Array.isArray(activeSession.participants) ? activeSession.participants : [];
        const onlineCount = participants.filter((hid) => Boolean(getHostInfo(hid)?.online)).length;
        els.chatTitle.textContent = activeSession.title || 'Group Chat';
        const leadId = activeSession.leadHostId || '';
        const leadInfo = leadId ? getHostInfo(leadId) : null;
        const leadOffline = Boolean(leadId && !(leadInfo && leadInfo.online));
        els.hostStatusDot.className = `status-dot ${(onlineCount > 0 && !leadOffline) ? 'online' : 'offline'}`;
        renderRoomStatus(`Group Chat · ${onlineCount}/${participants.length} 在线`,
          leadId ? `${leadInfo?.displayName || leadId}${leadOffline ? ' (离线)' : ''}` : '');
        renderRoomContextBanner(activeSession);
        renderRoomBatchBanner(activeSession);
        if (els.roomRenameBtn) {
          els.roomRenameBtn.classList.remove('hidden');
          els.roomRenameBtn.title = '重命名 Group Chat';
          els.roomRenameBtn.setAttribute('aria-label', '重命名 Group Chat');
        }
        if (els.locateSessionBtn) els.locateSessionBtn.classList.toggle('hidden', !activeSession.sessionId);
        if (els.copySessionIdBtn) els.copySessionIdBtn.classList.toggle('hidden', !activeSession.sessionId);
        if (els.roomMembersBtn) {
          els.roomMembersBtn.classList.remove('hidden');
          if (els.roomMembersLabel) els.roomMembersLabel.textContent = `${participants.length} Agent`;
        }
        if (els.smLedgerBtn) els.smLedgerBtn.classList.add('hidden');
        if (els.smPolicyBtn) els.smPolicyBtn.classList.add('hidden');
        renderSuperMasterReasoningPicker();
        if (els.relayModeBadge) els.relayModeBadge.classList.add('hidden');
        window.HostLoadUi?.syncHostLoadViews({ pillEl: els.hostLoadPill, noticeEl: els.hostLoadNoticeBar, isRoom: true });
        renderHostUpdateBanner(null);
        renderDevicesUpdateBadge();
        if (els.modelSelect) { els.modelSelect.classList.add('hidden'); els.modelSelect.textContent = ''; if (els.modelSelect.dataset) { els.modelSelect.dataset.baseHidden = '1'; delete els.modelSelect.dataset.capabilityDisabled; } }
        renderSessions();
        return;
      }
      const isSmActive = Boolean(activeSession && activeSession.isSuperMaster);
      const hasSessionId = Boolean(activeSession && activeSession.sessionId);
      if (els.roomRenameBtn) {
        if (hasSessionId && !isSmActive) {
          els.roomRenameBtn.classList.remove('hidden');
          els.roomRenameBtn.title = '重命名会话';
          els.roomRenameBtn.setAttribute('aria-label', '重命名会话');
        } else {
          els.roomRenameBtn.classList.add('hidden');
        }
      }
      if (els.locateSessionBtn) els.locateSessionBtn.classList.toggle('hidden',
        !hasSessionId || isSmActive || activeSession?.sessionRole === 'project_coordinator' || isWorkOrderExecutionSession(activeSession));
      if (els.copySessionIdBtn) els.copySessionIdBtn.classList.toggle('hidden', !hasSessionId || isSmActive);
      if (els.roomMembersBtn) els.roomMembersBtn.classList.add('hidden');
      if (els.smLedgerBtn) els.smLedgerBtn.classList.toggle('hidden', !isSmActive);
      if (els.smPolicyBtn) els.smPolicyBtn.classList.toggle('hidden', !isSmActive);
      renderSuperMasterReasoningPicker();
      renderRoomContextBanner(null);
      renderRoomBatchBanner(null);

      if (activeSession && activeSession.hostId) {
        // Never hijack the active session's real host when it goes offline.
        state.selectedHostId = activeSession.hostId;
      } else {
        const selectedObj = hosts.find((h) => h.hostId === state.selectedHostId);
        if ((!selectedObj || !selectedObj.online) && onlineHosts.length > 0) {
          state.selectedHostId = onlineHosts[0].hostId;
        } else if (!selectedObj && hosts.length > 0) {
          state.selectedHostId = hosts[0].hostId;
        }
      }

      const current = hosts.find((h) => h.hostId === state.selectedHostId);
      const machineTag = current && current.machine ? ` · ${current.machine}` : '';
      if (current && current.online) {
        els.hostStatusDot.className = 'status-dot online';
        els.hostStatusText.textContent = `${current.displayName}${machineTag} ${hostActivityLabel(current)}`;
      } else if (current) {
        els.hostStatusDot.className = 'status-dot offline';
        els.hostStatusText.textContent = `${current.displayName}${machineTag} 离线`;
      } else if (activeSession && activeSession.hostId) {
        els.hostStatusDot.className = 'status-dot offline';
        els.hostStatusText.textContent = `${activeSession.hostId} 离线`;
      } else {
        els.hostStatusDot.className = 'status-dot offline';
        els.hostStatusText.textContent = '等待家里电脑上线…';
      }
      renderHostUpdateBanner(current);
      window.HostLoadUi?.syncHostLoadViews({ pillEl: els.hostLoadPill, noticeEl: els.hostLoadNoticeBar, host: current, hosts, isRoom: false, language: window.SidebarI18n?.getLanguage() || 'zh-CN', onSwitchHost: (alt) => alt?.online && createNewSession({ hostId: alt.hostId }) });
      renderDevicesUpdateBadge();
      renderModels(current);
      window.CloudAgentUi.syncCapabilityControls(els, getActiveCapabilities(current, activeSession), { sessionId: activeSession?.sessionId || '', hasActiveSession: Boolean(activeSession), draftRelayArmed: Boolean(!activeSession && isDraftRelayEnabled?.()) });
      renderSessions();
      refreshHostSwitcher?.();
    }

    function renderDevicesUpdateBadge() {
      if (!els.devicesBtn) return;
      const outdatedCount = state.hosts.filter((h) => h && h.online && h.updateAvailable).length;
      const hasUpdate = outdatedCount > 0;
      els.devicesBtn.classList.toggle('has-update', hasUpdate);
      els.devicesBtn.title = nav(hasUpdate ? 'settingsUpdates' : 'settings', outdatedCount);
      els.devicesBtn.setAttribute('aria-label', els.devicesBtn.title);
    }

    function normalizeMachineKey(machine) {
      return String(machine || '').trim().toLowerCase();
    }

    function findSameMachineHelperHost(targetHost) {
      if (!targetHost) return null;
      const key = normalizeMachineKey(targetHost.machine);
      if (!key) return null;
      const peers = state.hosts.filter(
        (h) => h && h.online && h.hostId !== targetHost.hostId && normalizeMachineKey(h.machine) === key,
      );
      if (peers.length === 0) return null;
      return peers.find((h) => h.adapterType === 'copilot-cli') || peers[0];
    }

    function buildPeerUpgradePrompt(targetHost) {
      const recVer = targetHost.recommendedVersion ? `v${targetHost.recommendedVersion}` : '最新版本';
      const name = targetHost.displayName || targetHost.hostId;
      const machineLabel = targetHost.machine ? `本机（${targetHost.machine}）` : '本机';
      const origin = window.location.origin;
      if (targetHost.adapterType === 'dsh') {
        const tgzName = targetHost.recommendedVersion
          ? `dsh-web-agent-hub-${targetHost.recommendedVersion}.tgz`
          : 'dsh-web-agent-hub-latest.tgz';
        const tgzUrl = `${origin}/releases/dsh-plugin/${tgzName}`;
        return [
          `请帮我把${machineLabel}上的 DSH 插件「${name}」（dsh-web-agent-hub）升级到 ${recVer}（零 GitHub 依赖，使用自托管 CDN）：`,
          `1. 从自托管地址直接下载 ${tgzName} 到 $env:USERPROFILE\\.dsh\\profiles\\desktop\\.desktop-plugin-artifacts：curl.exe -fsSL -o <path> "${tgzUrl}"；`,
          '2. 使用 DSH Desktop 内置 `dsh.cmd plugin --profile desktop add <tgz>` 完成壳子安装；',
          '3. 检查当前是否有正在执行的 DSH 活跃对话 turn，切勿强行中断；若已空闲，请告知我重启 DSH Desktop 完成生效（装好薄壳后，后续业务更新将自动 By-Turn Drain 免重启热更）。',
        ].join('\n');
      }
      if (targetHost.adapterType === 'copilot-cli') {
        return [
          `请帮我把${machineLabel}上的 Copilot Worker 节点「${name}」升级到 ${recVer}（零 GitHub/Git 依赖，使用自托管 CDN）：`,
          `1. 请求 ${origin}/releases/copilot-worker/manifest.json 获取最新版本、bundle.bin 下载地址与 sha256；`,
          '2. 若本机已由 supervisor.mjs（HTTP CDN 模式）托管，确认其自动通过 By-Turn Drain 热切换即可（新 turn 立即用新版，旧 turn 自然收尾）；否则启动 HTTP 模式 supervisor.mjs；',
          '3. 如需手动重启进程，请先确认无活跃对话 turn，切勿强行中断。',
        ].join('\n');
      }
      return [
        `请帮我把${machineLabel}上的节点「${name}」（${targetHost.adapterType || 'adapter'}）升级到 ${recVer}，并在空闲时重启对应 worker 进程。`,
      ].join('\n');
    }

    function hasDshThinShell(host) {
      if (!host) return false;
      if (host.updateStatus && host.updateStatus.managed) return true;
      const m = String(host.version || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
      if (!m) return false;
      const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
      return maj > 0 || (maj === 0 && (min > 2 || (min === 2 && pat >= 24)));
    }

    function buildHostUpgradeCommand(host) {
      if (!host) return '';
      const origin = window.location.origin;
      if (host.adapterType === 'dsh') {
        const ver = host.recommendedVersion || '';
        const tgzName = ver ? `dsh-web-agent-hub-${ver}.tgz` : 'dsh-web-agent-hub-latest.tgz';
        const tgzUrl = `${origin}/releases/dsh-plugin/${tgzName}`;
        return [
          '$artifactDir = "$env:USERPROFILE\\.dsh\\profiles\\desktop\\.desktop-plugin-artifacts"',
          'New-Item -ItemType Directory -Force -Path $artifactDir | Out-Null',
          `$tgz = Join-Path $artifactDir "${tgzName}"`,
          `curl.exe -fsSL -o $tgz "${tgzUrl}"`,
          '& "$env:LOCALAPPDATA\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd" plugin --profile desktop add $tgz',
        ].join('\n');
      }
      if (host.adapterType === 'copilot-cli') {
        return [
          `$env:COPILOT_WORKER_MANIFEST_URL = "${origin}/releases/copilot-worker/manifest.json"`,
          '$env:COPILOT_WORKER_UPDATE_MODE = "http"',
          'Start-Process -FilePath node -ArgumentList "$env:USERPROFILE\\web-agent-hub\\adapters\\copilot-worker\\src\\supervisor.mjs" -WindowStyle Hidden',
        ].join('\n');
      }
      return '# 请按对应适配器的发布渠道拉取最新版并在空闲时重启进程';
    }

    function buildHostUpgradeHint(host) {
      if (!host) return '';
      if (host.adapterType === 'dsh') {
        return hasDshThinShell(host)
          ? '已支持免重启自动热更，点「立即远程升级」或等待自动更新即可；重装壳子可用下方命令。'
          : '执行下方命令安装薄壳，确认无活跃对话后重启 DSH Desktop（之后自动热更免重启）。';
      }
      if (host.adapterType === 'copilot-cli') {
        const httpManaged = Boolean(host.updateStatus && host.updateStatus.managed && host.updateStatus.mode === 'http');
        return httpManaged
          ? '已由 CDN 自动托管（By-Turn Drain），点「立即远程升级」或等待自动更新即可。'
          : '执行下方命令切换为自托管 CDN 自动更新。';
      }
      return '更新对应适配器并重启节点进程。';
    }

    function openHostUpdateModal(host) {
      if (!host || !els.hostUpdateModal) return;
      const name = host.displayName || host.hostId;
      const adapterLabel = host.adapterLabel
        || (host.adapterType === 'dsh'
          ? 'DSH 插件'
          : (host.adapterType === 'copilot-cli' ? 'Copilot Worker' : window.CloudAgentUi.formatAdapterLabel(host)));

      if (els.hostUpdateModalTitle) {
        els.hostUpdateModalTitle.textContent = `升级「${name}」`;
      }
      if (els.hostUpdateModalMeta) {
        const metaParts = [
          ...(host.machine ? [`物理机 ${host.machine}`] : []),
          `节点 ${host.hostId}`,
          adapterLabel,
          hostUpdateVersionLabels(host).summary,
        ];
        els.hostUpdateModalMeta.textContent = metaParts.join(' · ');
      }
      if (els.hostUpdateModalHint) {
        els.hostUpdateModalHint.textContent = buildHostUpgradeHint(host);
      }
      const cmdText = buildHostUpgradeCommand(host);
      const promptText = buildPeerUpgradePrompt(host);
      if (els.hostUpdateModalCmd) {
        els.hostUpdateModalCmd.textContent = cmdText;
      }
      if (els.hostUpdateCopyCmdBtn) {
        els.hostUpdateCopyCmdBtn.dataset.copyText = cmdText;
        els.hostUpdateCopyCmdBtn.textContent = '复制升级命令';
      }
      if (els.hostUpdateCopyPromptBtn) {
        els.hostUpdateCopyPromptBtn.dataset.copyText = promptText;
        els.hostUpdateCopyPromptBtn.textContent = '复制给该机 Agent 的指令';
      }
      els.hostUpdateModal.classList.remove('hidden');
    }

    function closeHostUpdateModal() {
      if (els.hostUpdateModal) els.hostUpdateModal.classList.add('hidden');
    }

    function hostUpdateVersionLabels(host) {
      const current = String(host.version || '').trim().replace(/^v/, '');
      const recommended = String(host.recommendedVersion || '').trim().replace(/^v/, '');
      const target = recommended ? `v${recommended}` : '最新';
      if (current && recommended && current.split('+', 1)[0] === recommended.split('+', 1)[0]) {
        const build = `${target} 新构建${host.recommendedSha ? ` #${host.recommendedSha.slice(0, 7)}` : ''}`;
        return { target: build, summary: build };
      }
      return { target, summary: `${current ? `v${current}` : '旧版'} → ${target}` };
    }

    function hostUpdateDismissKey(host) {
      const versionKey = `${host.hostId}:${host.recommendedVersion || 'latest'}`;
      return host.recommendedSha ? `${versionKey}:${host.recommendedSha}` : versionKey;
    }

    function formatHostUpdateStatus(value) {
      const text = String(value || '').replace(/\s+/g, ' ').trim();
      const labels = {
        'status-unavailable': '节点正忙暂未回包，稍后自动重试',
        'active-turns': '有进行中任务，空闲后自动升级',
        'dirty-worktree': '工作区有未提交改动，已暂缓',
        'busy-or-stopped': '升级检查进行中',
      };
      return Object.hasOwn(labels, text) ? labels[text] : (text.length > 180 ? `${text.slice(0, 179)}…` : text);
    }

    function renderHostUpdateBanner(host) {
      if (!els.hostUpdateBanner || !els.hostUpdateText) return;
      if (state.gameRoom && state.gameRoom.active) {
        els.hostUpdateBanner.classList.add('hidden');
        return;
      }
      if (!host || !host.updateAvailable) {
        els.hostUpdateBanner.classList.add('hidden');
        return;
      }
      const dismissKey = hostUpdateDismissKey(host);
      if (state.dismissedHostUpdates.has(dismissKey)) {
        els.hostUpdateBanner.classList.add('hidden');
        return;
      }
      const { target, summary } = hostUpdateVersionLabels(host);
      const adapterLabel = host.adapterType === 'dsh'
        ? 'DSH 插件'
        : (host.adapterType === 'copilot-cli' ? 'Copilot Worker' : window.CloudAgentUi.formatAdapterLabel(host));
      const isOwner = Boolean(state.member && state.member.role === 'owner');
      const name = host.displayName || host.hostId;
      const updStatus = host.updateStatus && typeof host.updateStatus === 'object' ? host.updateStatus : null;
      const lastError = updStatus?.lastError;
      const deferred = ['active-turns', 'busy-or-stopped', 'status-unavailable'].includes(lastError);
      const quietAutoUpdate = host.controlPlane?.autoUpdateEnabled === true && !host.updateStale && (!lastError || deferred);
      els.hostUpdateBanner.classList.toggle('is-auto-update', quietAutoUpdate);
      const statusHint = updStatus
        ? (updStatus.lastError
          ? ` · ${formatHostUpdateStatus(updStatus.lastError)}`
          : (updStatus.managed ? ` · ${updStatus.mode === 'http' ? 'CDN 自动托管' : 'Supervisor 托管'}` : ' · 未由 supervisor 托管'))
        : '';
      els.hostUpdateText.textContent = isOwner
        ? `「${name}」宿主机 ${adapterLabel} 可更新（${summary}）${statusHint}`
        : `「${name}」宿主机 ${adapterLabel} 有新版本（${summary}），可提醒管理员升级`;

      const canRemoteUpdate = Boolean(
        isOwner
        && host.online
        && (host.adapterType === 'copilot-cli' || host.adapterType === 'dsh')
        && updStatus
        && updStatus.managed,
      );
      if (els.hostUpdateRemoteBtn) {
        els.hostUpdateRemoteBtn.dataset.targetHostId = host.hostId;
        els.hostUpdateRemoteBtn.textContent = '立即远程升级';
        els.hostUpdateRemoteBtn.disabled = false;
        els.hostUpdateRemoteBtn.classList.toggle('hidden', quietAutoUpdate || !canRemoteUpdate);
      }

      const peer = isOwner ? findSameMachineHelperHost(host) : null;
      if (els.hostUpdatePeerBtn) {
        if (peer && !quietAutoUpdate) {
          els.hostUpdatePeerBtn.textContent = `让同机「${peer.displayName || peer.hostId}」升级`;
          els.hostUpdatePeerBtn.dataset.targetHostId = host.hostId;
          els.hostUpdatePeerBtn.dataset.helperHostId = peer.hostId;
          els.hostUpdatePeerBtn.classList.remove('hidden');
        } else {
          els.hostUpdatePeerBtn.classList.add('hidden');
        }
      }
      if (els.hostUpdateGuideBtn) {
        els.hostUpdateGuideBtn.dataset.hostId = host.hostId;
        els.hostUpdateGuideBtn.textContent = quietAutoUpdate
          ? `${!deferred && updStatus?.lastResult === 'updating' ? '升级中' : '空闲自动升'} ${target}`
          : '升级指南';
        const tooltipStatus = !isOwner && deferred ? statusHint : '';
        els.hostUpdateGuideBtn.title = quietAutoUpdate
          ? `${els.hostUpdateText.textContent}${tooltipStatus} · 点击查看详情`
          : '升级指南';
        els.hostUpdateGuideBtn.classList.toggle('hidden', !quietAutoUpdate && !isOwner);
      }
      els.hostUpdateBanner.dataset.dismissKey = dismissKey;
      els.hostUpdateBanner.classList.remove('hidden');
    }

    function showHostUpdateFromSidebar(host) {
      state.dismissedHostUpdates.delete(hostUpdateDismissKey(host));
      renderHostUpdateBanner(host);
      toggleSidebar(false);
    }

    return {
      renderHosts,
      renderDevicesUpdateBadge,
      normalizeMachineKey,
      findSameMachineHelperHost,
      buildPeerUpgradePrompt,
      hasDshThinShell,
      buildHostUpgradeCommand,
      buildHostUpgradeHint,
      openHostUpdateModal,
      closeHostUpdateModal,
      hostUpdateVersionLabels,
      hostUpdateDismissKey,
      formatHostUpdateStatus,
      renderHostUpdateBanner,
      showHostUpdateFromSidebar,
    };
  }

  window.HubHostUpdateUI = {
    create: createHostUpdateUI,
  };
})();

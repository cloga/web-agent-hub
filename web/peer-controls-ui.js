(() => {
  'use strict';

  function createPeerControlsUI(deps) {
    const {
      state,
      els,
      api,
      embedMode,
      getActiveSession,
      isWorkOrderExecutionSession,
      isRoomSession,
      loadHosts,
      renderHosts,
      createNewSession,
      dispatchTurn,
      buildPeerUpgradePrompt,
      openHostUpdateModal,
      closeHostUpdateModal,
      openAdminModal,
      closeAdminModal,
      switchAdminTab,
      switchAdminAuthSubtab,
      showAgentTokenBox,
      loadAdminAgents,
      startQrCountdown,
      registerPasskey,
      loadAdminOverview,
      bootstrap,
      currentFavorites,
      composerReasoningOverrides,
      relayOptimisticQueue,
      attachmentDrafts,
      renderPendingAttachments,
      closeComposerMenu,
      renderCopilotQuota,
      provisionalFinals,
      autoResizePrompt,
      syncComposerActionButtons,
      showLogin,
      hubFavorites,
      refreshSessionsStatus,
      renderSidebarChrome,
      toggleSidebar,
      sidebarCollapse,
      toggleSidebarReorderMode,
      canEditComposerPreferences,
      saveComposerPreference,
      updateModelSelectLabel,
      modelStorageKey,
      updateSubModeSelectLabel,
      renderModels,
      handleSelectedFiles,
      openMcpSettingsModal,
      mcpSettings,
      hostActivityLabel,
      selectSession,
      syncActiveTurnRailTick,
      isNearMessageBottom,
    } = deps;

    let bound = false;
    let turnRailScrollRaf = 0;
    let hostSwitcher = null;
    let syncPromptPlaceholder = () => {};

    const isCoarsePointer = () => Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

    function syncPeerControls(session) {
      const active = session || getActiveSession();
      const sid = (active && active.sessionId) || state.activeSessionId || '';
      const hasSession = Boolean(sid);
      const isSm = Boolean(active && active.isSuperMaster);
      if (els.copySessionIdBtn) {
        els.copySessionIdBtn.classList.toggle('hidden', !hasSession || isSm);
      }
      if (els.locateSessionBtn) {
        els.locateSessionBtn.classList.toggle('hidden',
          !hasSession || isSm || active?.sessionRole === 'project_coordinator' || isWorkOrderExecutionSession(active));
      }
      if (els.roomRenameBtn && isSm) {
        els.roomRenameBtn.classList.add('hidden');
      }
    }

    function bindEvents() {
      if (bound) return { hostSwitcher, syncPromptPlaceholder };
      bound = true;

      if (els.copySessionIdBtn) {
        els.copySessionIdBtn.addEventListener('click', async () => {
          const sid = state.activeSessionId;
          if (!sid) return;
          let copied = false;
          try {
            await navigator.clipboard.writeText(sid);
            copied = true;
          } catch {}
          if (copied) {
            els.copySessionIdBtn.classList.add('copied');
            if (els.copySessionIdLabel) els.copySessionIdLabel.textContent = '已复制';
            setTimeout(() => {
              els.copySessionIdBtn.classList.remove('copied');
              if (els.copySessionIdLabel) els.copySessionIdLabel.textContent = '复制 ID';
            }, 2000);
          } else {
            window.prompt('复制当前会话 Session ID（在另一会话中使用 /peer <ID> <消息> 发送）：', sid);
          }
        });
      }

      if (els.shareSessionBtn) {
        els.shareSessionBtn.addEventListener('click', async () => {
          if (!state.activeSessionId) return;
          els.shareSessionBtn.disabled = true;
          try {
            const res = await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/share`, {
              method: 'POST',
              body: JSON.stringify({}),
            });
            const shareUrl = res.shareUrl || `${window.location.origin}/?session=${encodeURIComponent(state.activeSessionId)}`;
            let copied = false;
            try {
              await navigator.clipboard.writeText(shareUrl);
              copied = true;
            } catch {}
            if (copied) {
              els.shareSessionBtn.classList.add('copied');
              if (els.shareBtnLabel) els.shareBtnLabel.textContent = '已复制';
              setTimeout(() => {
                els.shareSessionBtn.classList.remove('copied');
                if (els.shareBtnLabel) els.shareBtnLabel.textContent = '分享';
              }, 2200);
            } else {
              window.prompt('复制会话链接（仅限有权限的已登录成员打开）：', shareUrl);
            }
          } catch (err) {
            alert(`生成会话链接失败：${err.message}`);
          } finally {
            els.shareSessionBtn.disabled = false;
          }
        });
      }

      if (els.hostUpdateRemoteBtn) {
        els.hostUpdateRemoteBtn.addEventListener('click', async () => {
          const targetId = els.hostUpdateRemoteBtn.dataset.targetHostId;
          if (!targetId) return;
          els.hostUpdateRemoteBtn.disabled = true;
          els.hostUpdateRemoteBtn.textContent = '下发中…';
          try {
            const res = await api(`/api/hosts/${encodeURIComponent(targetId)}/update`, { method: 'POST' });
            els.hostUpdateRemoteBtn.textContent = res && res.dispatched ? '已下发，等待重启' : '已请求';
            setTimeout(() => { loadHosts().catch(() => {}); }, 4000);
          } catch (err) {
            els.hostUpdateRemoteBtn.textContent = '立即远程升级';
            els.hostUpdateRemoteBtn.disabled = false;
            alert(`远程升级下发失败：${err.message}`);
          }
        });
      }
      if (els.hostUpdatePeerBtn) {
        els.hostUpdatePeerBtn.addEventListener('click', async () => {
          const targetId = els.hostUpdatePeerBtn.dataset.targetHostId;
          const helperId = els.hostUpdatePeerBtn.dataset.helperHostId;
          const targetHost = state.hosts.find((h) => h.hostId === targetId);
          const helperHost = state.hosts.find((h) => h.hostId === helperId);
          if (!targetHost || !helperHost) return;
          els.hostUpdatePeerBtn.disabled = true;
          try {
            state.selectedHostId = helperHost.hostId;
            renderHosts();
            await createNewSession({
              hostId: helperHost.hostId,
              title: `升级「${targetHost.displayName || targetHost.hostId}」`,
            });
            await dispatchTurn({
              prompt: buildPeerUpgradePrompt(targetHost),
              attachments: [],
              deliveryMode: 'normal',
            });
          } catch (err) {
            alert(`发起同机互助升级失败：${err.message}`);
          } finally {
            els.hostUpdatePeerBtn.disabled = false;
          }
        });
      }
      if (els.hostUpdateGuideBtn) {
        els.hostUpdateGuideBtn.addEventListener('click', () => {
          const hostId = els.hostUpdateGuideBtn.dataset.hostId || state.selectedHostId;
          const targetHost = state.hosts.find((h) => h.hostId === hostId) || state.hosts.find((h) => h && h.online && h.updateAvailable);
          if (targetHost) {
            openHostUpdateModal(targetHost);
          } else {
            openAdminModal({ tab: 'agents' });
          }
        });
      }
      if (els.hostUpdateModalClose) {
        els.hostUpdateModalClose.addEventListener('click', () => closeHostUpdateModal());
      }
      if (els.hostUpdateModal) {
        els.hostUpdateModal.addEventListener('click', (e) => {
          if (e.target === els.hostUpdateModal) closeHostUpdateModal();
        });
      }
      const bindHostUpdateCopy = (btn, defaultLabel) => {
        if (!btn) return;
        btn.addEventListener('click', async () => {
          const text = btn.dataset.copyText || '';
          if (!text) return;
          try {
            await navigator.clipboard.writeText(text);
            btn.textContent = '已复制 ✓';
            setTimeout(() => { btn.textContent = defaultLabel; }, 1800);
          } catch {
            window.prompt('复制以下内容：', text);
          }
        });
      };
      bindHostUpdateCopy(els.hostUpdateCopyCmdBtn, '复制升级命令');
      bindHostUpdateCopy(els.hostUpdateCopyPromptBtn, '复制给该机 Agent 的指令');
      if (els.hostUpdateDismissBtn) {
        els.hostUpdateDismissBtn.addEventListener('click', () => {
          const key = els.hostUpdateBanner && els.hostUpdateBanner.dataset.dismissKey;
          if (key) state.dismissedHostUpdates.add(key);
          if (els.hostUpdateBanner) els.hostUpdateBanner.classList.add('hidden');
        });
      }

      els.devicesBtn.addEventListener('click', () => openAdminModal());
      els.adminModalClose.addEventListener('click', () => closeAdminModal());
      els.adminModal.addEventListener('click', (e) => {
        if (e.target === els.adminModal) closeAdminModal();
      });
      if (els.tabBtnAppearance) {
        els.tabBtnAppearance.addEventListener('click', () => switchAdminTab('appearance'));
      }
      els.tabBtnAgents.addEventListener('click', () => switchAdminTab('agents'));
      els.tabBtnAuth?.addEventListener('click', () => switchAdminTab('auth'));
      els.tabBtnPasskeys.addEventListener('click', () => switchAdminTab('passkeys'));
      els.adminAuthSubtabs?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-auth-subtab]');
        if (btn) switchAdminAuthSubtab(btn.dataset.authSubtab);
      });

      els.agentCreateBtn.addEventListener('click', async () => {
        els.adminError.classList.add('hidden');
        const displayName = els.agentNameInput.value.trim();
        if (!displayName) {
          els.adminError.textContent = '请填写 Agent 名称（例如：家里 DSH 助手）。';
          els.adminError.classList.remove('hidden');
          return;
        }
        const checkedMembers = Array.from(
          els.agentMembersChecks.querySelectorAll('input[type="checkbox"]:checked'),
        ).map((el) => el.value);
        const allowedMembers = ['owner', ...checkedMembers];

        const adp = window.CloudAgentUi.readAdminAdapterPayload(els);
        if (adp.error) {
          els.adminError.textContent = adp.error;
          els.adminError.classList.remove('hidden');
          return;
        }
        els.agentCreateBtn.disabled = true;
        try {
          const res = await api('/api/agents/manage', {
            method: 'POST',
            body: JSON.stringify({
              displayName,
              agentId: els.agentIdInput.value.trim(),
              ...adp,
              allowedMembers,
            }),
          });
          els.agentNameInput.value = '';
          els.agentIdInput.value = '';
          if (els.agentCustomTypeInput) els.agentCustomTypeInput.value = '';
          if (els.agentLabelInput) els.agentLabelInput.value = '';
          showAgentTokenBox(`已创建「${res.agent.displayName}」（直接复制发给新机器 Agent）`, res.setupCommand, res.agentPrompt, res.installCommands || null);
          await Promise.all([loadAdminAgents(), loadHosts()]);
        } catch (err) {
          els.adminError.textContent = err.message;
          els.adminError.classList.remove('hidden');
        } finally {
          els.agentCreateBtn.disabled = false;
        }
      });

      if (els.agentCopyPromptBtn) {
        els.agentCopyPromptBtn.addEventListener('click', async () => {
          const text = (els.agentPromptCmd && els.agentPromptCmd.textContent) || '';
          if (!text) return;
          try {
            await navigator.clipboard.writeText(text);
            els.agentCopyPromptBtn.textContent = '已复制 ✓';
            setTimeout(() => {
              els.agentCopyPromptBtn.textContent = '复制给 Agent';
            }, 2000);
          } catch {
            els.adminError.textContent = '复制失败，请手动选中上方指令复制。';
            els.adminError.classList.remove('hidden');
          }
        });
      }

      els.agentCopyCmdBtn.addEventListener('click', async () => {
        const cmd = els.agentSetupCmd.textContent || '';
        if (!cmd) return;
        try {
          await navigator.clipboard.writeText(cmd);
          els.agentCopyCmdBtn.textContent = '已复制 ✓';
          setTimeout(() => {
            els.agentCopyCmdBtn.textContent = '复制命令';
          }, 2000);
        } catch {
          els.adminError.textContent = '复制失败，请手动选中上方命令复制。';
          els.adminError.classList.remove('hidden');
        }
      });

      els.adminGenQrBtn.addEventListener('click', async () => {
        els.adminError.classList.add('hidden');
        els.adminGenQrBtn.disabled = true;
        try {
          const res = await api('/api/auth/invites', {
            method: 'POST',
            body: JSON.stringify({
              memberId: els.adminMemberSelect.value,
              deviceLabel: els.adminDeviceLabel.value.trim(),
            }),
          });
          state.lastInviteUrl = res.inviteUrl;
          els.adminQrBox.textContent = '';
          if (window.HubQR && typeof window.HubQR.renderQrSvg === 'function') {
            els.adminQrBox.appendChild(window.HubQR.renderQrSvg(res.inviteUrl, { pixelSize: 220 }));
          }
          els.adminQrResult.classList.remove('hidden');
          startQrCountdown(res.expiresAt, res.displayName);
        } catch (err) {
          els.adminError.textContent = err.message;
          els.adminError.classList.remove('hidden');
        } finally {
          els.adminGenQrBtn.disabled = false;
        }
      });

      els.adminCopyLinkBtn.addEventListener('click', async () => {
        if (!state.lastInviteUrl) return;
        try {
          await navigator.clipboard.writeText(state.lastInviteUrl);
          els.adminCopyLinkBtn.textContent = '已复制链接 ✓';
          setTimeout(() => {
            els.adminCopyLinkBtn.textContent = '复制绑定链接';
          }, 2000);
        } catch {
          els.adminError.textContent = `请手动复制：${state.lastInviteUrl}`;
          els.adminError.classList.remove('hidden');
        }
      });

      els.bindSelfPasskeyBtn.addEventListener('click', async () => {
        els.adminError.classList.add('hidden');
        els.bindSelfPasskeyBtn.disabled = true;
        try {
          await registerPasskey({ deviceLabel: `${state.member.displayName}的当前设备` });
          await loadAdminOverview();
        } catch (err) {
          els.adminError.textContent = err.message;
          els.adminError.classList.remove('hidden');
        } finally {
          els.bindSelfPasskeyBtn.disabled = false;
        }
      });

      els.loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        els.loginError.classList.add('hidden');
        try {
          await api('/api/auth/login', {
            method: 'POST',
            body: JSON.stringify({ passcode: els.passcodeInput.value }),
          });
          els.passcodeInput.value = '';
          await bootstrap();
        } catch (err) {
          els.loginError.textContent = err.message;
          els.loginError.classList.remove('hidden');
        }
      });

      els.logoutBtn.addEventListener('click', async () => {
        const wasGithub = state.authMethod === 'github';
        await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
        state.member = null;
        window.HubProjects?.reset();
        currentFavorites();
        els.sessionList.replaceChildren();
        state.authMethod = null;
        state.sessions = [];
        composerReasoningOverrides.clear();
        relayOptimisticQueue.clearAll();
        attachmentDrafts.clearAll();
        state.pendingAttachments = attachmentDrafts.get(null);
        renderPendingAttachments();
        state.activeSessionId = null;
        closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu);
        renderCopilotQuota();
        state.messages = [];
        provisionalFinals.clear();
        if (els.promptInput) {
          els.promptInput.value = '';
          autoResizePrompt();
          syncComposerActionButtons();
        }
        if (wasGithub) {
          window.location.href = '/.auth/logout?post_logout_redirect_uri=/';
          return;
        }
        showLogin(false);
      });

      window.addEventListener('offline', () => hubFavorites.onOffline());
      window.addEventListener('online', () => { if (!embedMode && state.member) refreshSessionsStatus().catch(() => {}); });

      renderSidebarChrome();
      document.getElementById('sidebar-language-btn').addEventListener('click', () => {
        const locale = window.SidebarI18n.getLanguage() === 'en' ? 'zh-CN' : 'en';
        window.SidebarI18n.setLanguage(locale);
        renderSidebarChrome(); renderHosts(); syncPromptPlaceholder();
      });
      els.menuBtn.addEventListener('click', () => toggleSidebar(!els.sidebar.classList.contains('open')));
      els.sidebarBackdrop.addEventListener('click', () => toggleSidebar(false));
      if (els.sidebarCloseBtn) {
        els.sidebarCloseBtn.addEventListener('click', () => toggleSidebar(false));
      }
      sidebarCollapse.bindEvents();
      if (els.sidebarReorderBtn) {
        els.sidebarReorderBtn.addEventListener('click', () => toggleSidebarReorderMode());
      }

      els.modelSelect.addEventListener('change', () => {
        const active = getActiveSession();
        const prevModel = state.selectedModel || '';
        if (canEditComposerPreferences(active)) {
          const option = els.modelSelect.selectedOptions[0];
          if (!option || option.disabled) return;
          globalThis.hubTelemetry?.record('model.switched', { sessionId: state.activeSessionId, hostId: state.selectedHostId, fromModel: prevModel, toModel: option.value || '' });
          const value = option.value ? { mode: 'pinned', id: option.value } : { mode: 'automatic' };
          void saveComposerPreference(active, 'model', value);
          return;
        }
        state.selectedModel = els.modelSelect.value;
        globalThis.hubTelemetry?.record('model.switched', { sessionId: state.activeSessionId, hostId: state.selectedHostId, fromModel: prevModel, toModel: state.selectedModel || '' });
        updateModelSelectLabel();
        renderCopilotQuota();
        try {
          localStorage.setItem(modelStorageKey(state.selectedHostId, state.selectedSubMode), state.selectedModel);
        } catch {}
      });

      if (els.subModeSelect) {
        els.subModeSelect.addEventListener('change', () => {
          const host = state.hosts.find((item) => item.hostId === state.selectedHostId) || null;
          state.selectedSubMode = els.subModeSelect.value;
          state.selectedModel = '';
          updateSubModeSelectLabel();
          try {
            if (state.selectedHostId) {
              localStorage.setItem(`web_agent_hub_submode:${state.selectedHostId}`, state.selectedSubMode);
            }
          } catch {}
          renderModels(host);
          const active = getActiveSession();
          if (canEditComposerPreferences(active) && active.chatPreferences?.model?.value?.mode === 'pinned' && !state.selectedModel) {
            void saveComposerPreference(active, 'model', { mode: 'automatic' });
          }
        });
      }

      els.attachBtn.addEventListener('click', () => els.fileInput.click());
      els.fileInput.addEventListener('change', async () => {
        const files = Array.from(els.fileInput.files || []);
        els.fileInput.value = '';
        await handleSelectedFiles(files, { isFolder: false });
      });

      if (els.folderBtn && els.folderInput) {
        els.folderBtn.addEventListener('click', () => {
          closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu, true);
          els.folderInput.click();
        });
        els.folderInput.addEventListener('change', async () => {
          const files = Array.from(els.folderInput.files || []);
          els.folderInput.value = '';
          await handleSelectedFiles(files, { isFolder: true });
        });
      }

      if (els.mcpSettingsBtn) {
        els.mcpSettingsBtn.addEventListener('click', () => {
          closeComposerMenu(els.composerMoreBtn, els.composerMoreMenu);
          openMcpSettingsModal(els.composerMoreBtn);
        });
      }
      mcpSettings?.bindModalEvents();

      syncPromptPlaceholder = window.HostSwitcher?.bindResponsivePlaceholder(els.promptInput, () => window.SidebarI18n.getLanguage()) || (() => {});
      hostSwitcher = window.HostSwitcher?.createHostSwitcher({
        button: document.getElementById('host-switcher-btn'), menu: document.getElementById('host-switcher-menu'),
        getState: () => state, getActiveSession, hostActivityLabel, getLanguage: () => window.SidebarI18n.getLanguage(),
        findLatestHostSession: (hostId) => state.sessions.filter((s) => s && s.hostId === hostId && !isRoomSession(s) && !s.isSuperMaster && !s.archivedAt && s.sessionRole !== 'project_coordinator' && !isWorkOrderExecutionSession(s)).sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))[0] || null,
        onSelectHost: async (host, latest) => { if (latest && latest.sessionId !== state.activeSessionId) { await selectSession(latest.sessionId); } else if (!latest && host.online) { await createNewSession({ hostId: host.hostId }); } else if (host.online) { state.selectedHostId = host.hostId; renderHosts(); } },
        onNewChatOnHost: async (host) => { if (host && host.online) await createNewSession({ hostId: host.hostId }); },
        onManageHosts: () => openAdminModal(),
      }) || null;

      // Desktop resizable sidebar drawer (persisted to localStorage; double-click to reset)
      (() => {
        const STORAGE_KEY = 'web_agent_hub_sidebar_width';
        const DEFAULT_W = 288;
        const MIN_W = 220;
        const MAX_W = 520;
        const clampW = (val) => {
          const maxByViewport = Math.max(MIN_W, Math.min(MAX_W, Math.floor(window.innerWidth * 0.5)));
          return Math.max(MIN_W, Math.min(maxByViewport, Math.round(val)));
        };
        const applyWidth = (w, persist = false) => {
          const clamped = clampW(w);
          document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
          if (persist) {
            try { localStorage.setItem(STORAGE_KEY, String(clamped)); } catch {}
          }
        };
        try {
          const saved = Number(localStorage.getItem(STORAGE_KEY));
          if (Number.isFinite(saved) && saved >= MIN_W) {
            applyWidth(saved, false);
          }
        } catch {}

        const resizer = els.sidebarResizer;
        if (!resizer) return;
        let dragging = false;
        let lastW = DEFAULT_W;

        resizer.addEventListener('pointerdown', (e) => {
          if (window.innerWidth <= 768 || e.button !== 0) return;
          dragging = true;
          document.body.classList.add('is-resizing-sidebar');
          try { resizer.setPointerCapture(e.pointerId); } catch {}
          e.preventDefault();
        });

        resizer.addEventListener('pointermove', (e) => {
          if (!dragging) return;
          lastW = clampW(e.clientX);
          applyWidth(lastW, false);
        });

        const endDrag = (e) => {
          if (!dragging) return;
          dragging = false;
          document.body.classList.remove('is-resizing-sidebar');
          try { resizer.releasePointerCapture(e.pointerId); } catch {}
          applyWidth(lastW, true);
        };
        resizer.addEventListener('pointerup', endDrag);
        resizer.addEventListener('pointercancel', endDrag);

        resizer.addEventListener('dblclick', () => {
          applyWidth(DEFAULT_W, true);
        });
      })();

      if (els.messages) {
        els.messages.addEventListener('scroll', () => {
          if (!turnRailScrollRaf) {
            turnRailScrollRaf = requestAnimationFrame(() => {
              turnRailScrollRaf = 0;
              syncActiveTurnRailTick();
            });
          }
          if (state.isProgrammaticScroll) return;
          state.autoScrollPinned = isNearMessageBottom(64);
        }, { passive: true });
      }

      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', () => {
          if (!els.messages) return;
          const distFromBottom = els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight;
          if (distFromBottom < 120) {
            els.messages.scrollTop = els.messages.scrollHeight;
          }
        });
      }

      return { hostSwitcher, syncPromptPlaceholder };
    }

    return {
      syncPeerControls,
      bindEvents,
      isCoarsePointer,
      getHostSwitcher: () => hostSwitcher,
      refreshHostSwitcher: () => hostSwitcher?.refresh(),
    };
  }

  window.HubPeerControlsUI = {
    create: createPeerControlsUI,
  };
})();

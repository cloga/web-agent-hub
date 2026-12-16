(function (root) {
  'use strict';

  function McpSettingsController(deps) {
    const {
      state,
      els,
      api,
      sendHostCommand,
      dispatchTurn,
      getActiveSession,
      isRoomSession,
      hostTooltip,
      computeMessagesRenderSignature,
      renderMessages,
    } = deps || {};

    // ── Inline MCP OAuth & Live Settings ─────────────────────────────
    function getMcpSessionMap(sessionId, create = false) {
      const sid = String(sessionId || '');
      if (!sid) return null;
      let map = state.mcpStatusBySession.get(sid);
      if (!map && create) {
        map = new Map();
        state.mcpStatusBySession.set(sid, map);
      }
      return map || null;
    }

    function getMcpTargetHostId() {
      const sess = getActiveSession();
      if (isRoomSession(sess)) return '';
      return String((sess && sess.hostId) || state.selectedHostId || '').trim();
    }

    function formatMcpName(serverId, displayName) {
      if (displayName && String(displayName).trim()) return String(displayName).trim();
      const raw = String(serverId || '').trim();
      if (!raw) return 'MCP Server';
      if (raw.toLowerCase() === 'workiq') return 'Work IQ';
      return raw.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    }

    function normalizeMcpServerKey(serverId) {
      return String(serverId || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
    }

    function createMcpIconSvg(size = 16) {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.9');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      const paths = [
        'M12 22v-5',
        'M9 8V2',
        'M15 8V2',
        'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z',
      ];
      for (const d of paths) {
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
      }
      return svg;
    }

    async function sendHostMcpCommand(type, payload = {}) {
      const hostId = getMcpTargetHostId();
      const sid = state.activeSessionId || '';
      if (!hostId || !sid) throw new Error('请先选择宿主机对话。');
      await sendHostCommand({ hostId, sessionId: sid, type, payload });
    }

    function openMcpAuthUrl(url) {
      if (!url || !/^https?:\/\//i.test(url)) return false;
      try {
        const w = window.open(url, '_blank', 'noopener,noreferrer');
        return Boolean(w);
      } catch {
        return false;
      }
    }

    function isLoopbackMcpOAuth(entry) {
      if (!entry || !entry.authUrl) return false;
      if (entry.authorizationId) return false;
      if (entry.callbackMode === 'cloud') return false;
      if (entry.callbackMode === 'loopback') return true;
      try {
        const u = new URL(entry.authUrl);
        const redir = u.searchParams.get('redirect_uri') || '';
        if (/^http:\/\/(127\.0\.0\.1|localhost):\d+/i.test(redir)) return true;
      } catch {
        // ignore malformed URL
      }
      return !entry.authorizationId;
    }

    function validateLoopbackCallbackInput(rawUrl) {
      const trimmed = String(rawUrl || '').trim();
      if (!trimmed) {
        return { ok: false, error: '请先粘贴跳转后的 127.0.0.1 回调链接' };
      }
      if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
        return { ok: false, error: '回调链接包含非法空白字符，请完整复制地址栏链接' };
      }
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: '链接格式无效，请粘贴以 http://127.0.0.1:端口/ 开头的完整链接' };
      }
      const host = parsed.hostname.toLowerCase();
      const port = Number(parsed.port);
      if (parsed.protocol !== 'http:' || parsed.username || parsed.password || (host !== '127.0.0.1' && host !== 'localhost') || !parsed.port || !Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, error: '仅支持 http://127.0.0.1:<端口>/... 或 http://localhost:<端口>/... 回调链接' };
      }
      return { ok: true, url: parsed.toString() };
    }

    async function submitMcpLoopbackCallback(serverId, rawUrl) {
      const sid = state.activeSessionId || '';
      const hostId = getMcpTargetHostId();
      if (!sid || !hostId || !serverId) return;
      const draftKey = `${sid}|${serverId}`;
      const check = validateLoopbackCallbackInput(rawUrl);
      if (!check.ok) {
        state.mcpLoopbackErrorByKey.set(draftKey, check.error);
        renderMessages();
        return;
      }

      state.mcpLoopbackErrorByKey.delete(draftKey);
      state.mcpLoopbackDraftByKey.delete(draftKey);

      const map = getMcpSessionMap(sid, true);
      const existing = map.get(serverId) || {};
      upsertMcpServerStatus(sid, {
        ...existing,
        serverId,
        status: 'connecting',
        blocking: true,
        inlinePromoted: true,
        error: '',
        message: '正在转发回调链接至宿主机完成认证…',
      }, hostId);

      try {
        await api(`/api/sessions/${encodeURIComponent(sid)}/mcp/oauth/relay`, {
          method: 'POST',
          body: JSON.stringify({ serverId, hostId, callbackUrl: check.url }),
        });
      } catch (err) {
        upsertMcpServerStatus(sid, {
          ...existing, serverId, status: 'error', blocking: true,
          error: err.message || '提交回调链接失败，请重试',
        }, hostId);
      }
    }

    const MCP_CONNECTED_AUTO_CLEAR_MS = 10000;

    function clearMcpConnectedAutoClearTimer(sessionId, serverKey) {
      const key = `${String(sessionId || '').trim()}|${String(serverKey || '').trim()}`;
      const timer = state.mcpConnectedAutoClearTimers.get(key);
      if (timer) {
        clearTimeout(timer);
        state.mcpConnectedAutoClearTimers.delete(key);
      }
    }

    function scheduleMcpConnectedAutoClear(sessionId, serverId, normKey) {
      const sid = String(sessionId || '').trim();
      const timerKey = `${sid}|${normKey || serverId}`;
      clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
      const timer = setTimeout(() => {
        state.mcpConnectedAutoClearTimers.delete(timerKey);
        const map = getMcpSessionMap(sid, false);
        if (!map) return;
        let changed = false;
        for (const [k, v] of map.entries()) {
          if (!v || v.status !== 'connected') continue;
          if (k === serverId || (normKey && normalizeMcpServerKey(k || v.displayName) === normKey)) {
            if (v.inlinePromoted || v.blocking) {
              v.inlinePromoted = false;
              v.blocking = false;
              changed = true;
            }
          }
        }
        if (changed && sid === state.activeSessionId) {
          renderMcpNoticeBar();
          renderMessages();
        }
      }, MCP_CONNECTED_AUTO_CLEAR_MS);
      state.mcpConnectedAutoClearTimers.set(timerKey, timer);
    }

    function upsertMcpServerStatus(sessionId, rawEntry = {}, fallbackHostId = '') {
      const sid = String(sessionId || state.activeSessionId || '').trim();
      const rawServerId = String(rawEntry.serverId || rawEntry.name || '').trim();
      if (!sid || !rawServerId) return;

      const map = getMcpSessionMap(sid, true);
      const normKey = normalizeMcpServerKey(rawServerId);
      let existingKey = '';
      if (map.has(rawServerId)) {
        existingKey = rawServerId;
      } else if (normKey) {
        for (const k of map.keys()) {
          if (normalizeMcpServerKey(k) === normKey) {
            existingKey = k;
            break;
          }
        }
      }
      const prev = existingKey ? (map.get(existingKey) || {}) : {};
      // Prefer canonical slug serverId (without spaces) when merging e.g. "workiq" vs "Work IQ"
      const serverId = existingKey && !/\s/.test(existingKey) && /\s/.test(rawServerId)
        ? existingKey
        : rawServerId;
      if (existingKey && existingKey !== serverId) {
        map.delete(existingKey);
      }

      const status = String(rawEntry.status || prev.status || 'auth_required').trim();
      const blocking = typeof rawEntry.blocking === 'boolean'
        ? rawEntry.blocking
        : (status === 'connected' ? false : Boolean(prev.blocking));
      const authUrl = rawEntry.authUrl !== undefined
        ? String(rawEntry.authUrl || '').trim()
        : String(prev.authUrl || '').trim();
      const shouldPromoteInline = Boolean(rawEntry.inlinePromoted)
        || Boolean(prev.inlinePromoted)
        || blocking;

      const next = {
        serverId,
        displayName: formatMcpName(serverId, rawEntry.displayName || prev.displayName),
        status,
        authUrl,
        authorizationId: rawEntry.authorizationId !== undefined
          ? String(rawEntry.authorizationId || '').trim()
          : String(prev.authorizationId || '').trim(),
        authMode: rawEntry.authMode || prev.authMode || '',
        callbackMode: rawEntry.callbackMode || prev.callbackMode || '',
        blocking,
        error: rawEntry.error !== undefined ? String(rawEntry.error || '') : (status === 'connected' ? '' : String(prev.error || '')),
        message: rawEntry.message !== undefined ? String(rawEntry.message || '') : String(prev.message || ''),
        toolsCount: typeof rawEntry.toolsCount === 'number' ? rawEntry.toolsCount : prev.toolsCount,
        needsRetry: typeof rawEntry.needsRetry === 'boolean' ? rawEntry.needsRetry : Boolean(prev.needsRetry),
        inlinePromoted: shouldPromoteInline,
        hostId: rawEntry.hostId || fallbackHostId || prev.hostId || getMcpTargetHostId(),
        updatedAt: Number(rawEntry.ts || Date.now()),
      };
      const changed = existingKey !== serverId
        || computeMessagesRenderSignature([{ ...prev, updatedAt: 0 }]) !== computeMessagesRenderSignature([{ ...next, updatedAt: 0 }]);

      map.set(serverId, next);

      if (status === 'connected') {
        if ((next.inlinePromoted || next.blocking) && changed) {
          scheduleMcpConnectedAutoClear(sid, serverId, normKey);
        } else if (!next.inlinePromoted && !next.blocking) {
          clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
        }
      } else {
        clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
      }

      // Clear dismiss flag only when a previously connected server loses auth
      if (status === 'auth_required' && prev.status === 'connected') {
        const dismissed = state.mcpDismissedBySession.get(sid);
        if (dismissed) {
          dismissed.delete(serverId);
          if (normKey) dismissed.delete(normKey);
        }
      }

      // If user clicked "Sign in" and host just returned an authUrl, open it once
      const launchKey = `${sid}|${serverId}`;
      const pendingLaunch = state.mcpPendingOAuthLaunch.get(launchKey);
      if (pendingLaunch && next.authUrl && pendingLaunch.openedUrl !== next.authUrl) {
        pendingLaunch.openedUrl = next.authUrl;
        openMcpAuthUrl(next.authUrl);
      }
      if (status === 'connected' || status === 'error') {
        state.mcpPendingOAuthLaunch.delete(launchKey);
      }
      if (status === 'connected') {
        state.mcpLoopbackDraftByKey.delete(launchKey);
        state.mcpLoopbackErrorByKey.delete(launchKey);
      }

      // Also reflect status inside open MCP Settings modal list
      if (state.mcpSettingsData && Array.isArray(state.mcpSettingsData.servers)) {
        const found = state.mcpSettingsData.servers.find((s) => s.serverId === serverId);
        if (found) {
          found.status = status;
          if (next.error) found.error = next.error;
          else if (status === 'connected') found.error = '';
        }
        if (state.mcpSettingsModalOpen) renderMcpSettingsList();
      }

      if (changed && sid === state.activeSessionId) {
        renderMcpNoticeBar();
        renderMessages();
      }
    }

    async function triggerMcpOAuthStart(serverId, { blocking = true, callbackMode = '' } = {}) {
      const sid = state.activeSessionId || '';
      const hostId = getMcpTargetHostId();
      if (!sid || !hostId || !serverId) return;

      const dismissed = state.mcpDismissedBySession.get(sid);
      if (dismissed) {
        dismissed.delete(serverId);
        const normKey = normalizeMcpServerKey(serverId);
        if (normKey) dismissed.delete(normKey);
      }

      const map = getMcpSessionMap(sid, true);
      const existing = map.get(serverId) || {};
      const launchKey = `${sid}|${serverId}`;
      state.mcpPendingOAuthLaunch.set(launchKey, { requestedAt: Date.now(), openedUrl: '' });

      // If an authUrl is already known, open immediately inside the click gesture
      if (existing.authUrl) {
        state.mcpPendingOAuthLaunch.get(launchKey).openedUrl = existing.authUrl;
        openMcpAuthUrl(existing.authUrl);
      }

      upsertMcpServerStatus(sid, {
        ...existing,
        serverId,
        status: 'connecting',
        blocking: blocking || Boolean(existing.blocking),
        inlinePromoted: true,
        error: '',
        message: 'Opening browser sign-in…',
      }, hostId);

      try {
        await api(`/api/sessions/${encodeURIComponent(sid)}/mcp/oauth/start`, {
          method: 'POST',
          body: JSON.stringify({ serverId, hostId, ...(callbackMode ? { callbackMode } : {}) }),
        });
      } catch (err) {
        upsertMcpServerStatus(sid, {
          serverId, status: 'error', blocking: true,
          error: err.message || 'Failed to start OAuth sign-in',
        }, hostId);
      }
    }

    async function sendMcpReconnect(serverId) {
      const sid = state.activeSessionId || '';
      const hostId = getMcpTargetHostId();
      if (!sid || !hostId || !serverId) return;
      const dismissed = state.mcpDismissedBySession.get(sid);
      if (dismissed) {
        dismissed.delete(serverId);
        const normKey = normalizeMcpServerKey(serverId);
        if (normKey) dismissed.delete(normKey);
      }
      upsertMcpServerStatus(sid, {
        serverId,
        status: 'connecting',
        blocking: true,
        error: '',
        message: 'Reconnecting MCP server…',
      }, hostId);
      try {
        await sendHostMcpCommand('mcp.reconnect', { serverId });
      } catch (error) {
        upsertMcpServerStatus(sid, {
          serverId,
          status: 'error',
          blocking: true,
          error: error.message,
        }, hostId);
      }
    }

    function retryLastUserMessageForMcp(serverId) {
      const sid = state.activeSessionId || '';
      if (!sid || state.streamingTurnId || state.sendingTurn) return;
      const lastUser = [...state.messages].reverse().find((m) => m && m.role === 'user' && String(m.text || '').trim());
      if (!lastUser) return;
      const map = getMcpSessionMap(sid, false);
      clearMcpConnectedAutoClearTimer(sid, normalizeMcpServerKey(serverId) || serverId);
      if (map && map.has(serverId)) {
        const entry = map.get(serverId);
        entry.needsRetry = false;
        map.delete(serverId);
      }
      renderMcpNoticeBar();
      renderMessages();
      dispatchTurn({
        prompt: lastUser.text,
        attachments: [],
        deliveryMode: 'normal',
      }).catch((err) => alert(`重试发送失败：${err.message}`));
    }

    function dismissMcpInlineEntry(sessionId, entry) {
      const sid = String(sessionId || state.activeSessionId || '').trim();
      if (!sid || !entry) return;
      const serverId = String(entry.serverId || '').trim();
      const normKey = normalizeMcpServerKey(serverId || entry.displayName);
      clearMcpConnectedAutoClearTimer(sid, normKey || serverId);
      let set = state.mcpDismissedBySession.get(sid);
      if (!set) {
        set = new Set();
        state.mcpDismissedBySession.set(sid, set);
      }
      if (serverId) set.add(serverId);
      if (normKey) set.add(normKey);

      const map = getMcpSessionMap(sid, false);
      if (map) {
        for (const [k, v] of Array.from(map.entries())) {
          if (k === serverId || (normKey && normalizeMcpServerKey(k || v?.displayName) === normKey)) {
            map.delete(k);
          }
        }
      }
      if (serverId) state.mcpPendingOAuthLaunch.delete(`${sid}|${serverId}`);
      renderMessages();
      renderMcpNoticeBar();
    }

    function renderMcpNoticeBar() {
      if (!els.mcpNoticeBar) return;
      const sess = getActiveSession();
      const inRoom = isRoomSession(sess);
      const hasHost = Boolean(getMcpTargetHostId());

      if (els.mcpSettingsBtn) {
        els.mcpSettingsBtn.classList.toggle('hidden', inRoom || !hasHost);
      }

      els.mcpNoticeBar.textContent = '';
      if (inRoom || !state.activeSessionId) {
        els.mcpNoticeBar.classList.add('hidden');
        return;
      }

      const map = getMcpSessionMap(state.activeSessionId, false);
      const dismissed = state.mcpDismissedBySession.get(state.activeSessionId) || new Set();
      const noticeEntries = [];
      if (map) {
        for (const entry of map.values()) {
          const normKey = normalizeMcpServerKey(entry.serverId || entry.displayName);
          if (dismissed.has(entry.serverId) || (normKey && dismissed.has(normKey))) continue;
          // Non-blocking auth_required servers show in the lightweight notice bar
          if (!entry.blocking && !entry.inlinePromoted && entry.status === 'auth_required') {
            noticeEntries.push(entry);
          }
        }
      }

      if (noticeEntries.length === 0) {
        els.mcpNoticeBar.classList.add('hidden');
        return;
      }

      els.mcpNoticeBar.classList.remove('hidden');
      for (const entry of noticeEntries) {
        const item = document.createElement('div');
        item.className = 'mcp-notice-row';

        const lead = document.createElement('div');
        lead.className = 'mcp-notice-lead';
        lead.appendChild(createMcpIconSvg(15));

        const text = document.createElement('span');
        text.textContent = `MCP server "${entry.displayName}" requires sign-in.`;
        lead.appendChild(text);

        const actions = document.createElement('span');
        actions.className = 'mcp-notice-actions';

        const signInBtn = document.createElement('button');
        signInBtn.type = 'button';
        signInBtn.className = 'mcp-inline-link-btn';
        signInBtn.textContent = 'Sign in';
        signInBtn.addEventListener('click', () => {
          triggerMcpOAuthStart(entry.serverId, { blocking: false });
        });

        const dot = document.createElement('span');
        dot.className = 'mcp-notice-sep';
        dot.textContent = '·';

        const settingsBtn = document.createElement('button');
        settingsBtn.type = 'button';
        settingsBtn.className = 'mcp-inline-link-btn';
        settingsBtn.textContent = 'Open MCP settings';
        settingsBtn.addEventListener('click', () => {
          openMcpSettingsModal();
        });

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'mcp-notice-dismiss';
        dismissBtn.textContent = '×';
        dismissBtn.title = '忽略此提示';
        dismissBtn.setAttribute('aria-label', 'Dismiss notice');
        dismissBtn.addEventListener('click', () => {
          let set = state.mcpDismissedBySession.get(state.activeSessionId);
          if (!set) {
            set = new Set();
            state.mcpDismissedBySession.set(state.activeSessionId, set);
          }
          set.add(entry.serverId);
          renderMcpNoticeBar();
        });

        actions.append(signInBtn, dot, settingsBtn, dismissBtn);
        item.append(lead, actions);
        els.mcpNoticeBar.appendChild(item);
      }
    }

    function renderMcpInlineCardsTo(container) {
      if (!container || !state.activeSessionId) return;
      const map = getMcpSessionMap(state.activeSessionId, false);
      if (!map || map.size === 0) return;

      const dismissed = state.mcpDismissedBySession.get(state.activeSessionId) || new Set();
      const inlineEntries = [];
      const seenKeys = new Set();
      for (const entry of map.values()) {
        if (!entry.blocking && !entry.inlinePromoted) continue;
        const dedupKey = normalizeMcpServerKey(entry.serverId || entry.displayName);
        if (dismissed.has(entry.serverId) || (dedupKey && dismissed.has(dedupKey))) continue;
        if (dedupKey && seenKeys.has(dedupKey)) continue;
        if (dedupKey) seenKeys.add(dedupKey);
        inlineEntries.push(entry);
      }
      if (inlineEntries.length === 0) return;

      for (const entry of inlineEntries) {
        const row = document.createElement('div');
        row.className = 'msg-row assistant mcp-auth-row';
        row.dataset.mcpServerId = entry.serverId;

        const card = document.createElement('div');
        card.className = 'mcp-auth-card';
        card.dataset.status = entry.status;

        const head = document.createElement('div');
        head.className = 'mcp-auth-card-head';

        const identity = document.createElement('div');
        identity.className = 'mcp-auth-card-identity';

        const iconBox = document.createElement('span');
        iconBox.className = 'mcp-auth-card-icon';
        iconBox.appendChild(createMcpIconSvg(18));

        const meta = document.createElement('div');
        meta.className = 'mcp-auth-card-text';

        const title = document.createElement('div');
        title.className = 'mcp-auth-card-title';
        if (entry.status === 'connected') {
          title.textContent = `${entry.displayName} is connected`;
        } else if (entry.status === 'connecting') {
          title.textContent = `Connecting to ${entry.displayName}…`;
        } else if (entry.status === 'error') {
          title.textContent = `${entry.displayName} sign-in failed`;
        } else {
          title.textContent = `${entry.displayName} needs you to sign in again`;
        }

        const subtitle = document.createElement('div');
        subtitle.className = 'mcp-auth-card-subtitle';
        if (entry.status === 'connected') {
          const toolsSuffix = typeof entry.toolsCount === 'number' ? ` (${entry.toolsCount} tools loaded)` : '';
          subtitle.textContent = entry.message || `Tools refreshed in this session${toolsSuffix}.`;
        } else if (entry.status === 'connecting') {
          subtitle.textContent = entry.message || 'Finish connecting in your browser.';
        } else if (entry.status === 'error') {
          subtitle.textContent = entry.error || entry.message || 'Authentication failed. Try signing in again.';
        } else {
          subtitle.textContent = entry.message || 'Finish connecting in your browser.';
        }

        meta.append(title, subtitle);
        identity.append(iconBox, meta);

        const pill = document.createElement('span');
        pill.className = 'mcp-status-pill';
        pill.dataset.status = entry.status;
        if (entry.status === 'connected') pill.textContent = 'Connected';
        else if (entry.status === 'connecting') pill.textContent = 'Connecting…';
        else if (entry.status === 'error') pill.textContent = 'Failed';
        else pill.textContent = 'Sign-in required';

        head.append(identity, pill);
        card.appendChild(head);

        const actions = document.createElement('div');
        actions.className = 'mcp-auth-card-actions';

        if (entry.status === 'auth_required' || entry.status === 'error') {
          const signInBtn = document.createElement('button');
          signInBtn.type = 'button';
          signInBtn.className = 'btn-primary';
          signInBtn.textContent = 'Sign in again';
          signInBtn.addEventListener('click', () => {
            triggerMcpOAuthStart(entry.serverId, { blocking: true });
          });
          actions.appendChild(signInBtn);

          if (entry.status === 'error') {
            const reconnectBtn = document.createElement('button');
            reconnectBtn.type = 'button';
            reconnectBtn.className = 'btn-secondary';
            reconnectBtn.textContent = 'Reconnect';
            reconnectBtn.addEventListener('click', () => {
              sendMcpReconnect(entry.serverId);
            });
            actions.appendChild(reconnectBtn);
          }
        } else if (entry.status === 'connecting') {
          if (entry.authUrl) {
            const openLink = document.createElement('a');
            openLink.className = 'btn-primary';
            openLink.href = entry.authUrl;
            openLink.target = '_blank';
            openLink.rel = 'noopener noreferrer';
            openLink.textContent = 'Open browser sign-in ↗';
            actions.appendChild(openLink);
          }
          const reconnectBtn = document.createElement('button');
          reconnectBtn.type = 'button';
          reconnectBtn.className = 'btn-secondary';
          reconnectBtn.textContent = 'Check / Reconnect';
          reconnectBtn.addEventListener('click', () => {
            sendMcpReconnect(entry.serverId);
          });
          actions.appendChild(reconnectBtn);
        } else if (entry.status === 'connected') {
          const hasUserMsg = state.messages.some((m) => m && m.role === 'user' && String(m.content || m.text || '').trim());
          if (hasUserMsg && !state.streamingTurnId) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'btn-primary';
            retryBtn.textContent = 'Retry last message';
            retryBtn.addEventListener('click', () => {
              retryLastUserMessageForMcp(entry.serverId);
            });
            actions.appendChild(retryBtn);
          }
        }

        const settingsBtn = document.createElement('button');
        settingsBtn.type = 'button';
        settingsBtn.className = 'btn-secondary';
        settingsBtn.textContent = 'Open MCP settings';
        settingsBtn.addEventListener('click', () => {
          openMcpSettingsModal();
        });
        actions.appendChild(settingsBtn);

        const closeCardBtn = document.createElement('button');
        closeCardBtn.type = 'button';
        closeCardBtn.className = 'btn-secondary';
        closeCardBtn.textContent = 'Dismiss';
        closeCardBtn.addEventListener('click', () => {
          dismissMcpInlineEntry(state.activeSessionId, entry);
        });
        actions.appendChild(closeCardBtn);

        card.appendChild(actions);

        if (entry.status === 'connecting' && isLoopbackMcpOAuth(entry)) {
          const draftKey = `${state.activeSessionId}|${entry.serverId}`;
          const relayBox = document.createElement('div');
          relayBox.className = 'mcp-loopback-box';

          const steps = document.createElement('div');
          steps.className = 'mcp-loopback-steps';
          steps.textContent = '1. 打开登录页 → 2. 复制跳转后的 127.0.0.1 地址栏链接 → 3. 粘贴提交完成认证';
          relayBox.appendChild(steps);

          const inputRow = document.createElement('div');
          inputRow.className = 'mcp-loopback-row';

          const urlInput = document.createElement('input');
          urlInput.type = 'url';
          urlInput.className = 'mcp-loopback-input';
          urlInput.placeholder = '粘贴 http://127.0.0.1:xxxx/?code=... 回调链接';
          urlInput.autocomplete = 'off';
          urlInput.spellcheck = false;
          urlInput.setAttribute('aria-label', 'Loopback OAuth 回调链接');
          urlInput.value = state.mcpLoopbackDraftByKey.get(draftKey) || '';
          urlInput.addEventListener('input', () => {
            state.mcpLoopbackDraftByKey.set(draftKey, urlInput.value);
            if (state.mcpLoopbackErrorByKey.has(draftKey)) {
              state.mcpLoopbackErrorByKey.delete(draftKey);
            }
          });
          urlInput.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              submitMcpLoopbackCallback(entry.serverId, urlInput.value);
            }
          });

          const submitBtn = document.createElement('button');
          submitBtn.type = 'button';
          submitBtn.className = 'btn-primary mcp-loopback-submit';
          submitBtn.textContent = '提交完成认证';
          submitBtn.addEventListener('click', () => {
            submitMcpLoopbackCallback(entry.serverId, urlInput.value);
          });

          inputRow.append(urlInput, submitBtn);
          relayBox.appendChild(inputRow);

          const validationErr = state.mcpLoopbackErrorByKey.get(draftKey);
          if (validationErr) {
            const errEl = document.createElement('p');
            errEl.className = 'mcp-auth-card-error';
            errEl.textContent = validationErr;
            relayBox.appendChild(errEl);
          }

          card.appendChild(relayBox);
        }

        row.appendChild(card);
        container.appendChild(row);
      }
    }

    let mcpSettingsReturnFocus = null;

    function openMcpSettingsModal(returnFocus = document.activeElement) {
      if (!els.mcpSettingsModal) return;
      const hostId = getMcpTargetHostId();
      mcpSettingsReturnFocus = returnFocus;
      state.mcpSettingsModalOpen = true;
      state.mcpSettingsError = '';
      els.mcpSettingsModal.classList.remove('hidden');
      if (els.mcpSettingsHostBadge) {
        const host = state.hosts.find((h) => h.hostId === hostId);
        els.mcpSettingsHostBadge.textContent = host ? (host.displayName || host.hostId) : (hostId || '未连接宿主机');
        els.mcpSettingsHostBadge.title = host ? hostTooltip(host) : hostId || '';
        els.mcpSettingsHostBadge.classList.remove('hidden');
      }
      els.mcpSettingsClose?.focus();
      refreshMcpSettings();
    }

    function closeMcpSettingsModal() {
      if (!els.mcpSettingsModal) return;
      state.mcpSettingsModalOpen = false;
      els.mcpSettingsModal.classList.add('hidden');
      mcpSettingsReturnFocus?.focus();
      mcpSettingsReturnFocus = null;
    }

    async function refreshMcpSettings() {
      const hostId = getMcpTargetHostId();
      if (!hostId) {
        state.mcpSettingsLoading = false;
        state.mcpSettingsError = '请先选择一个非群聊的宿主机对话。';
        renderMcpSettingsList();
        return;
      }
      state.mcpSettingsLoading = true;
      state.mcpSettingsError = '';
      renderMcpSettingsList();

      try {
        await sendHostMcpCommand('mcp.list', {});
      } catch (error) {
        state.mcpSettingsLoading = false;
        state.mcpSettingsError = error.message;
        renderMcpSettingsList();
      }
    }

    async function toggleMcpServer(serverId, enabled) {
      const sid = state.activeSessionId || '';
      const hostId = getMcpTargetHostId();
      if (!hostId || !sid || !serverId) return;

      state.mcpSettingsPendingToggle.add(serverId);
      state.mcpSettingsError = '';
      renderMcpSettingsList();

      try {
        await api(`/api/sessions/${encodeURIComponent(sid)}/mcp/toggle`, {
          method: 'POST',
          body: JSON.stringify({ serverId, enabled, hostId }),
        });
      } catch (err) {
        state.mcpSettingsPendingToggle.delete(serverId);
        state.mcpSettingsError = err.message || '切换 MCP 开关失败';
        renderMcpSettingsList();
      }
    }

    function renderMcpSettingsList() {
      if (!els.mcpSettingsList) return;
      if (els.mcpSettingsError) {
        els.mcpSettingsError.textContent = state.mcpSettingsError || '';
        els.mcpSettingsError.classList.toggle('hidden', !state.mcpSettingsError);
      }

      els.mcpSettingsList.textContent = '';

      if (state.mcpSettingsLoading && !state.mcpSettingsData) {
        const loading = document.createElement('div');
        loading.className = 'mcp-settings-empty';
        loading.textContent = '正在从宿主机读取 MCP Server 列表…';
        els.mcpSettingsList.appendChild(loading);
        return;
      }

      const data = state.mcpSettingsData;
      if (!data) {
        const empty = document.createElement('div');
        empty.className = 'mcp-settings-empty';
        empty.textContent = '暂无 MCP Server 数据，点击“刷新”重试。';
        els.mcpSettingsList.appendChild(empty);
        return;
      }

      if (els.mcpSettingsHint) {
        if (data.supported === false && data.reason) {
          els.mcpSettingsHint.textContent = data.reason;
        } else if (data.settingsPath) {
          els.mcpSettingsHint.textContent = `切换开关将写入 ${data.settingsPath} 的 disabledMcpServers 并热重载当前会话。`;
        }
      }

      const servers = Array.isArray(data.servers) ? data.servers : [];
      if (servers.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'mcp-settings-empty';
        empty.textContent = data.supported === false
          ? (data.reason || '当前宿主机适配器不支持远程 MCP 管理。')
          : '当前会话未配置任何 MCP Server。';
        els.mcpSettingsList.appendChild(empty);
        return;
      }

      for (const srv of servers) {
        const row = document.createElement('div');
        row.className = 'mcp-server-row';

        const info = document.createElement('div');
        info.className = 'mcp-server-info';

        const nameLine = document.createElement('div');
        nameLine.className = 'mcp-server-name-line';

        const nameEl = document.createElement('span');
        nameEl.className = 'mcp-server-name';
        nameEl.textContent = formatMcpName(srv.serverId, srv.displayName);

        const pill = document.createElement('span');
        const st = String(srv.status || 'disabled');
        pill.className = 'mcp-status-pill';
        pill.dataset.status = st;
        if (st === 'connected') pill.textContent = 'Connected';
        else if (st === 'auth_required') pill.textContent = 'Sign-in required';
        else if (st === 'connecting') pill.textContent = 'Connecting…';
        else if (st === 'error') pill.textContent = 'Error';
        else pill.textContent = 'Disabled';
        nameLine.append(nameEl, pill);

        const sub = document.createElement('div');
        sub.className = 'mcp-server-meta';
        const subParts = [srv.serverId];
        if (srv.source) subParts.push(srv.source);
        if (srv.error) subParts.push(srv.error);
        sub.textContent = subParts.join(' · ');

        info.append(nameLine, sub);

        const controls = document.createElement('div');
        controls.className = 'mcp-server-controls';

        if (st === 'auth_required' || st === 'error') {
          const signInBtn = document.createElement('button');
          signInBtn.type = 'button';
          signInBtn.className = 'btn-primary';
          signInBtn.textContent = 'Sign in';
          signInBtn.addEventListener('click', () => {
            closeMcpSettingsModal();
            triggerMcpOAuthStart(srv.serverId, { blocking: true });
          });
          controls.appendChild(signInBtn);
        } else if (srv.enabled) {
          const reconnectBtn = document.createElement('button');
          reconnectBtn.type = 'button';
          reconnectBtn.className = 'btn-secondary';
          reconnectBtn.textContent = 'Reconnect';
          reconnectBtn.addEventListener('click', () => {
            sendMcpReconnect(srv.serverId);
          });
          controls.appendChild(reconnectBtn);
        }

        const switchLabel = document.createElement('label');
        switchLabel.className = 'mcp-switch';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = Boolean(srv.enabled);
        checkbox.disabled = state.mcpSettingsPendingToggle.has(srv.serverId) || data.supported === false;
        checkbox.setAttribute('aria-label', `Toggle ${srv.serverId}`);
        checkbox.addEventListener('change', () => {
          toggleMcpServer(srv.serverId, checkbox.checked);
        });
        const slider = document.createElement('span');
        slider.className = 'mcp-switch-track';
        switchLabel.append(checkbox, slider);
        controls.appendChild(switchLabel);

        row.append(info, controls);
        els.mcpSettingsList.appendChild(row);
      }
    }

    function handleMcpStatusEvent(targetSid, payload, hostId) {
      upsertMcpServerStatus(targetSid || state.activeSessionId, payload || {}, hostId || '');
    }

    function handleMcpServersEvent(targetSid, payload, hostId) {
      const p = payload || {};
      state.mcpSettingsLoading = false;
      state.mcpSettingsPendingToggle.clear();
      if (p.error && !Array.isArray(p.servers)) {
        state.mcpSettingsError = String(p.error);
      } else {
        state.mcpSettingsError = p.error ? String(p.error) : '';
        state.mcpSettingsData = p;
      }
      const sid = targetSid || state.activeSessionId;
      if (sid && Array.isArray(p.servers)) {
        for (const srv of p.servers) {
          if (srv && srv.status === 'auth_required' && srv.enabled) {
            upsertMcpServerStatus(sid, {
              serverId: srv.serverId,
              displayName: srv.displayName,
              status: 'auth_required',
              blocking: false,
              error: srv.error || '',
            }, hostId || '');
          }
        }
      }
      if (state.mcpSettingsModalOpen) {
        renderMcpSettingsList();
      }
    }

    function bindModalEvents() {
      if (els.mcpSettingsClose) {
        els.mcpSettingsClose.addEventListener('click', closeMcpSettingsModal);
      }
      if (els.mcpSettingsRefreshBtn) {
        els.mcpSettingsRefreshBtn.addEventListener('click', refreshMcpSettings);
      }
      if (els.mcpSettingsModal) {
        els.mcpSettingsModal.addEventListener('click', (e) => {
          if (e.target === els.mcpSettingsModal) closeMcpSettingsModal();
        });
      }
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && state.mcpSettingsModalOpen) {
          e.preventDefault();
          closeMcpSettingsModal();
        }
      });
    }

    Object.assign(this, {
      validateLoopbackCallbackInput,
      upsertMcpServerStatus,
      handleMcpStatusEvent,
      handleMcpServersEvent,
      renderMcpNoticeBar,
      renderMcpInlineCardsTo,
      openMcpSettingsModal,
      closeMcpSettingsModal,
      refreshMcpSettings,
      sendMcpReconnect,
      toggleMcpServer,
      renderMcpSettingsList,
      bindModalEvents,
    });
  }

  root.McpSettingsController = McpSettingsController;
})(typeof globalThis !== 'undefined' ? globalThis : window);

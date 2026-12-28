(function () {
  const MAX_DRAFT_CONTENT_CHARS = 4000;

  function canForwardMessageToChief({ message, activeSession, hasChiefTarget = false } = {}) {
    if (!message || !String(message.content || '').trim()) return false;
    if (message.role === 'user' || message.role === 'system') return false;
    if (!activeSession || activeSession.isSuperMaster) return false;
    return Boolean(hasChiefTarget);
  }

  function buildChiefHandoffDraft({ message, sourceSession, refUrl = '' } = {}) {
    const title = String(sourceSession?.title || '当前会话').trim();
    const hostId = String(sourceSession?.hostId || '').trim();
    const workspace = String(sourceSession?.workspaceTitle || sourceSession?.workspacePath || '').trim();
    const meta = [hostId, workspace].filter(Boolean).join(' · ');
    const raw = String(message?.content || '').trim();
    const body = raw.length > MAX_DRAFT_CONTENT_CHARS
      ? `${raw.slice(0, MAX_DRAFT_CONTENT_CHARS)}\n…（内容较长已截断，完整内容请见来源链接）`
      : raw;

    const header = [
      '[来自会话转交]',
      `- 来源会话：${title}${meta ? ` (${meta})` : ''}`,
      ...(refUrl ? [`- 定位链接：${refUrl}`] : []),
    ];
    return `${header.join('\n')}\n\n${body}`;
  }

  async function forwardMessageToChief({
    message,
    sourceSession,
    buildMessageReferenceUrl,
    getCurrentSuperMasterSession,
    createSuperMasterSession,
    selectSession,
    promptInput,
    saveDraft,
    showToast,
    chiefLabel = 'Chief',
    superMasterHostId = '',
  } = {}) {
    if (!message || !sourceSession) return false;
    const refUrl = typeof buildMessageReferenceUrl === 'function'
      ? buildMessageReferenceUrl(message, sourceSession)
      : '';
    const draft = buildChiefHandoffDraft({ message, sourceSession, refUrl });

    let chief = typeof getCurrentSuperMasterSession === 'function' ? getCurrentSuperMasterSession() : null;
    if (chief?.sessionId) {
      await selectSession(chief.sessionId);
    } else if (typeof createSuperMasterSession === 'function') {
      await createSuperMasterSession({ hostId: superMasterHostId || '' });
      chief = typeof getCurrentSuperMasterSession === 'function' ? getCurrentSuperMasterSession() : null;
    }
    if (!chief?.sessionId) return false;

    const input = typeof promptInput === 'function' ? promptInput() : promptInput;
    if (input) {
      const existing = String(input.value || '').trim();
      input.value = existing ? `${existing}\n\n${draft}` : draft;
      if (typeof saveDraft === 'function' && chief?.sessionId) {
        saveDraft(chief.sessionId, input.value);
      }
      if (typeof input.dispatchEvent === 'function' && typeof Event === 'function') {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (typeof input.focus === 'function') input.focus();
    }

    if (typeof showToast === 'function') {
      showToast(`已带入 ${chiefLabel} 输入框，确认后发送`);
    }
    return true;
  }

  function buildHandoffBannerModel(session) {
    if (!session || typeof session !== 'object') {
      return { continuedFrom: null, continuedIn: [] };
    }
    const rawFrom = session.handoffFrom;
    let continuedFrom = null;
    if (rawFrom && typeof rawFrom === 'object' && typeof rawFrom.sessionId === 'string' && rawFrom.sessionId.trim()) {
      const fromTitle = String(rawFrom.title || 'Previous session').trim();
      const fromHostId = String(rawFrom.hostId || '').trim();
      const fromWorkspace = String(rawFrom.workspaceTitle || '').trim();
      continuedFrom = {
        sessionId: rawFrom.sessionId.trim(),
        title: fromTitle,
        hostId: fromHostId,
        workspaceTitle: fromWorkspace,
        at: String(rawFrom.at || '').trim(),
        label: `Continued from ${fromTitle}`,
      };
    }

    const rawTo = Array.isArray(session.handoffTo) ? session.handoffTo : [];
    const continuedIn = [];
    for (const item of rawTo) {
      if (!item || typeof item !== 'object' || typeof item.sessionId !== 'string' || !item.sessionId.trim()) continue;
      const toTitle = String(item.title || 'Continued session').trim();
      const toHostId = String(item.hostId || '').trim();
      const toWorkspace = String(item.workspaceTitle || '').trim();
      continuedIn.push({
        sessionId: item.sessionId.trim(),
        title: toTitle,
        hostId: toHostId,
        workspaceTitle: toWorkspace,
        at: String(item.at || '').trim(),
        label: toHostId ? `Continued in ${toTitle} · ${toHostId}` : `Continued in ${toTitle}`,
      });
    }

    return { continuedFrom, continuedIn };
  }

  async function executeCrossHostHandoff({
    api,
    sourceSessionId,
    targetHostId,
    targetWorkspacePath = '',
    targetWorkspaceTitle = '',
    targetWorkspaceId = '',
    targetModel = '',
    title = '',
    note = '',
  } = {}) {
    if (typeof api !== 'function') {
      throw new Error('executeCrossHostHandoff requires an api helper function.');
    }
    const sid = String(sourceSessionId || '').trim();
    const hid = String(targetHostId || '').trim();
    if (!sid) throw new Error('sourceSessionId is required.');
    if (!hid) throw new Error('targetHostId is required.');

    const payload = {
      targetHostId: hid,
      ...(targetWorkspacePath ? { targetWorkspacePath: String(targetWorkspacePath) } : {}),
      ...(targetWorkspaceTitle ? { targetWorkspaceTitle: String(targetWorkspaceTitle) } : {}),
      ...(targetWorkspaceId ? { targetWorkspaceId: String(targetWorkspaceId) } : {}),
      ...(targetModel ? { targetModel: String(targetModel) } : {}),
      ...(title ? { title: String(title) } : {}),
      ...(note ? { note: String(note) } : {}),
    };
    return api(`/api/sessions/${encodeURIComponent(sid)}/handoff`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  window.HubChiefHandoff = Object.freeze({
    canForwardMessageToChief,
    buildChiefHandoffDraft,
    forwardMessageToChief,
    buildHandoffBannerModel,
    executeCrossHostHandoff,
  });
})();

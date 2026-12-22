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

  window.HubChiefHandoff = Object.freeze({
    canForwardMessageToChief,
    buildChiefHandoffDraft,
    forwardMessageToChief,
  });
})();

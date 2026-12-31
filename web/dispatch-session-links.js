(function (root) {
  'use strict';

  function append(container, links) {
    if (!Array.isArray(links) || !links.length) return container;
    const list = document.createElement('ul');
    list.className = 'dispatch-session-links';
    list.setAttribute('aria-label', '执行会话');
    for (const link of links) {
      if (typeof link?.sessionId !== 'string' || !link.sessionId
        || link.href !== `/?session=${encodeURIComponent(link.sessionId)}`) continue;
      const item = document.createElement('li');
      const anchor = document.createElement('a');
      anchor.className = 'dispatch-session-link';
      anchor.setAttribute('href', link.href);
      const title = document.createElement('strong');
      title.textContent = `${link.title || link.sessionId} →`;
      const details = document.createElement('small');
      details.textContent = [
        link.hostName && link.hostName !== link.hostId ? `${link.hostName} (${link.hostId})` : link.hostId,
        link.sessionId, link.workOrderId,
      ].filter(Boolean).join(' · ');
      anchor.append(title, details);
      anchor.addEventListener('click', (event) => {
        const jump = root.HumanDecisionsUi?.jumpToSourceSession;
        if (typeof jump !== 'function' || event.defaultPrevented || event.button !== 0
          || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        jump(link.sessionId);
      });
      item.appendChild(anchor);
      list.appendChild(item);
    }
    if (list.childElementCount) container.appendChild(list);
    return container;
  }

  function needsRefresh(message) {
    return !message.dispatchedSessions
      && Boolean((message.workOrderMeta || message.dispatchMeta || message.superMasterVerificationMeta)?.workOrderId);
  }

  root.HubDispatchSessionLinks = { append, needsRefresh };
})(typeof window !== 'undefined' ? window : globalThis);

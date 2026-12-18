(() => {
  'use strict';

  window.createDecisionInboxModal = (api) => {
    const byId = (id) => document.getElementById(id);
    const modal = byId('sm-ledger-modal');
    const title = byId('sm-ledger-scope-title');
    const closeButton = byId('sm-ledger-close');
    const refreshButton = byId('sm-ledger-refresh-btn');
    const tabs = byId('sm-ledger-filters');
    const list = byId('sm-ledger-list');
    const error = byId('sm-ledger-error');
    const app = byId('app-view');
    const inboxes = new WeakMap();
    let active;

    function renderError() {
      error.textContent = active?.refreshError || active?.source.getError() || '';
      error.classList.toggle('hidden', !error.textContent || issue.active);
    }

    const issue = new window.LedgerIssue({
      api, search: byId('sm-ledger-issue-search'), panel: byId('sm-ledger-issue-panel'),
      getProjectId: () => active?.source.projectId,
      setOpen(open) {
        tabs.classList.toggle('hidden', open);
        list.classList.toggle('hidden', open);
        renderError();
      },
    });

    function close({ restoreFocus = true } = {}) {
      if (!active) return;
      const previous = active;
      active = null;
      issue.reset({ clearQuery: true });
      modal.classList.add('hidden');
      app.inert = false;
      if (restoreFocus) previous.restoreFocus();
    }

    function render(source) {
      if (active?.source !== source) return;
      renderError();
      const focused = document.activeElement;
      const focusWasInside = modal.contains(focused);
      active.inbox.render(source.getOrders(), { focusWorkOrderId: active.focusWorkOrderId });
      if (focusWasInside && !modal.contains(document.activeElement)) {
        const replacement = focused.id && byId(focused.id);
        (replacement && modal.contains(replacement) ? replacement : closeButton).focus({ preventScroll: true });
      }
    }

    function highlight(view) {
      if (!view.focusWorkOrderId) return;
      const card = [...list.querySelectorAll('[data-ledger-wo-id]')]
        .find((node) => node.dataset.ledgerWoId === view.focusWorkOrderId);
      if (!card) return;
      card.scrollIntoView({ block: 'center' });
      card.classList.add('is-focus-highlight');
    }

    async function refresh(view, refreshData) {
      if (view.refreshing) return;
      view.refreshing = true;
      view.refreshError = '';
      if (document.activeElement === refreshButton) closeButton.focus({ preventScroll: true });
      refreshButton.disabled = true;
      renderError();
      try {
        await refreshData();
      } catch (error) {
        view.refreshError = `台账刷新失败：${error.message || error}。请点击“刷新”重试。`;
      } finally {
        view.refreshing = false;
        if (view === active) {
          refreshButton.disabled = false;
          render(view.source);
          highlight(view);
          view.focusWorkOrderId = '';
        }
      }
    }

    function open(source, { opener, restoreFocus = () => opener?.focus({ preventScroll: true }), focusWorkOrderId = '' }) {
      if (active?.source !== source) {
        close({ restoreFocus: false });
        if (!inboxes.has(source)) {
          const isActive = () => active?.source === source;
          inboxes.set(source, new window.DecisionInbox({
            ...source.options((options) => { if (isActive()) close(options); }, isActive),
            tabs, list, api, isActive, projectId: source.projectId, refresh: source.refresh,
            openIssue: (order) => { if (isActive()) return issue.openOrder(order); },
          }));
        }
        active = { source, restoreFocus, inbox: inboxes.get(source) };
        modal.dataset.inboxScope = source.projectId ? 'project' : 'global';
        list.scrollTop = 0;
        refreshButton.disabled = false;
        modal.classList.remove('hidden');
        app.inert = true;
      } else if (focusWorkOrderId) {
        issue.reset();
      }
      title.textContent = source.title;
      title.title = source.title;
      active.focusWorkOrderId = String(focusWorkOrderId);
      closeButton.focus({ preventScroll: true });
      render(source);
      highlight(active);
      return refresh(active, source.refresh);
    }

    refreshButton.addEventListener('click', () => {
      if (active) void refresh(active, issue.active ? issue.refresh : active.source.refresh);
    });
    closeButton.addEventListener('click', () => close());
    modal.addEventListener('click', (event) => {
      if (event.target === modal) close();
    });
    document.addEventListener('keydown', (event) => {
      if (!active || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Tab') {
        const controls = [...modal.querySelectorAll('button, input, textarea, select, a[href], summary, [tabindex]')]
          .filter((node) => node.tabIndex >= 0 && !node.disabled && node.getClientRects().length);
        const index = controls.indexOf(document.activeElement);
        const end = event.shiftKey ? 0 : controls.length - 1;
        if (index === end || index < 0) {
          event.preventDefault();
          controls[event.shiftKey ? controls.length - 1 : 0]?.focus({ preventScroll: true });
        }
      }
    });
    return { open, close, render, closeSource: (source) => { if (source && active?.source === source) close(); },
      forget: (source) => inboxes.delete(source),
      isBulkPending: (source) => inboxes.get(source)?.bulkPending };
  };
})();

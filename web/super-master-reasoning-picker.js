(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SuperMasterReasoningPicker = factory();
})(globalThis, function () {
  'use strict';

  const labels = Object.freeze({
    adaptive: '⚡ 动态', xhigh: '🔒 极高', high: '🔒 高',
    medium: '🔒 中', low: '🔒 低', auto: '默认',
  });

  function create({ elements, activeSession, panel, api, loadPolicy, onSaved, notify }) {
    const { smReasoningPicker: picker, smReasoningBtn: button, smReasoningBtnLabel: label,
      smReasoningMenu: menu, smReasoningOnceToggle: once } = elements;
    let override = null;
    let displayedSessionId = '';
    let saving = false;

    function overrideFor(sessionId) {
      return override?.sessionId === sessionId ? override : null;
    }

    function close() {
      menu?.classList.add('hidden');
      button?.setAttribute('aria-expanded', 'false');
    }

    function render() {
      if (!picker || !button || !label) return;
      const session = activeSession();
      const sessionId = session?.isSuperMaster ? session.sessionId : '';
      const oneTurn = overrideFor(sessionId);
      if (once && displayedSessionId !== sessionId) once.checked = Boolean(oneTurn);
      displayedSessionId = sessionId;
      picker.classList.toggle('hidden', !sessionId);
      if (!sessionId) { close(); return; }
      const policyEffort = panel.policy?.reasoningEffort || 'high';
      const effort = oneTurn?.effort || policyEffort;
      const text = labels[effort] || labels.high;
      label.textContent = oneTurn ? `${text} · 本轮` : text;
      button.classList.toggle('is-override', Boolean(oneTurn));
      button.disabled = saving;
      button.title = oneTurn
        ? `仅本轮覆写：${text}（提交后恢复持久化策略：${labels[policyEffort] || policyEffort}）`
        : `Super Master 推理深度（持久化策略：${text}）`;
      menu?.querySelectorAll('.composer-reasoning-option').forEach((option) => {
        option.setAttribute('aria-checked', String(option.getAttribute('data-effort') === effort));
      });
    }

    function consume(selection) {
      if (!selection || override !== selection) return;
      override = null;
      if (once && activeSession()?.sessionId === selection.sessionId) once.checked = false;
      render();
    }

    async function persist(effort) {
      if (saving) return;
      saving = true;
      render();
      try {
        if (!panel.policyEtag || panel.policyLoading) await loadPolicy();
        const etag = panel.policyEtag;
        if (!etag) throw new Error('未取得策略版本，请刷新后重试。');
        const data = await api('/api/super-master/policy', {
          method: 'PATCH',
          headers: { 'If-Match': etag },
          body: JSON.stringify({ reasoningEffort: effort }),
        });
        if (!data.policy || !data.etag) throw new Error('策略保存结果不完整，请刷新后确认。');
        onSaved(data, etag);
      } catch (error) {
        if (error.status === 412) {
          try {
            await loadPolicy();
          } catch (refreshError) {
            notify(`${error.message}（刷新失败：${refreshError.message}）`);
            return;
          }
        }
        notify(error.message || '保存推理深度失败');
      } finally {
        saving = false;
        render();
      }
    }

    function bind(doc) {
      if (!button || !menu) return;
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        if (menu.classList.contains('hidden')) {
          render();
          menu.classList.remove('hidden');
          button.setAttribute('aria-expanded', 'true');
        } else close();
      });
      menu.addEventListener('click', async (event) => {
        event.stopPropagation();
        const effort = event.target.closest('.composer-reasoning-option')?.getAttribute('data-effort');
        const session = activeSession();
        if (!session?.isSuperMaster || !Object.hasOwn(labels, effort)) return;
        close();
        if (once?.checked) {
          override = { sessionId: session.sessionId, effort };
          render();
        } else await persist(effort);
      });
      once?.addEventListener('change', () => {
        if (!once.checked) consume(overrideFor(activeSession()?.sessionId));
      });
      doc.addEventListener('click', close);
      doc.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); });
    }

    return { render, bind, overrideFor, consume };
  }

  return { create, labels };
});

import assert from 'node:assert/strict';

export async function verifyQueueUi(evaluate, viewport) {
  const result = await evaluate(`(async () => {
    const { state, renderQueueBanner, renderStreamingControls, renderApproval, handleHubEvent, renderSessions, loadMessages } = layoutFixture;
    const check = (condition, message) => { if (!condition) throw new Error('Queue: ' + message); };
    const q = (selector) => document.querySelector(selector);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const click = async (label, { icon = false } = {}) => {
      const target = q('#queue-banner button[aria-label="' + label + '"]');
      check(target && !target.disabled, 'enabled control ' + label);
      if (icon) {
        const path = target.querySelector('svg[aria-hidden="true"] path');
        check(path, 'decorative steer icon for ' + label);
        path.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      } else {
        target.click();
      }
      await settle();
    };
    const keys = ['queuedTurns', 'activeSessionId', 'editingQueueItemId', 'queueEditDraft',
      'queueCollapsed', 'streamingTurnId', 'sendingTurn', 'hosts', 'sessions', 'pendingApproval',
      'pendingAttachments', 'pendingReplyTo', 'messages', 'messagePaging', 'selectedModel', 'executionMode', 'autoScrollPinned'];
    const snapshot = Object.fromEntries(keys.map((key) => [key, state[key]]));
    const theme = document.documentElement.dataset.theme;
    const prompt = q('#prompt-input').value;
    const originalFetch = window.fetch;
    const originalAlert = window.alert;
    const originalConfirm = window.confirm;
    const sessionPath = '/api/sessions/queue-session';
    const queuePath = sessionPath + '/queue';
    const requests = [];
    const alerts = [];
    let revision = Date.now();
    let server = [];
    let editLock = null;
    let collapsed = false;
    let failAppend = false;
    let failSave = false;
    let timelineMessages = [];
    const appended = new Map();
    const declinedMessage = '当前轮次与排队消息的本机执行权限不同，已保留在原队列位置。';
    const make = (id, sessionId = 'queue-session') => ({
      id, sessionId, prompt: 'A complete queued message ' + id + ' with enough text to test truncation',
      attachments: id === 'q1' ? [{ attachmentId: 'image' }] : [],
      replyTo: id === 'q1' ? { messageId: 'quoted', senderName: 'Alex', excerpt: 'Stored quote excerpt' } : null,
    });
    const serverSnapshot = () => ({
      sessionId: 'queue-session', queuedTurns: server.map((item) => ({ ...item })),
      editLock, queueVersion: ++revision, queueCollapsed: collapsed,
    });
    window.alert = (message) => alerts.push(message);
    window.fetch = async (url, options = {}) => {
      const requestUrl = String(url);
      const method = options.method || 'GET';
      if (method === 'GET' && requestUrl.split('?', 1)[0] === sessionPath + '/messages') return {
        ok: true, json: async () => ({ messages: timelineMessages, session: state.sessions[0] }),
      };
      const request = { url: requestUrl, method, body: null };
      requests.push(request);
      const match = requestUrl.match(/^\\/api\\/sessions\\/queue-session\\/queue(?:\\/([^/]+))?(?:\\/(steer))?$/);
      check(match, 'queue actions must use server API, never browser turn dispatch: ' + url);
      const body = options.body ? JSON.parse(options.body) : null;
      request.body = body;
      const itemId = match[1];
      const item = server.find((entry) => entry.id === itemId);
      if (method === 'POST' && itemId === 'recover') {
        return { ok: false, status: 409, json: async () => ({ error: 'Still waiting for an active turn' }) };
      } else if (method === 'POST' && !itemId) {
        if (!appended.has(body.clientItemId)) {
          appended.set(body.clientItemId, true);
          server.push({ ...body, id: body.clientItemId, sessionId: 'queue-session' });
          collapsed = false;
        }
        if (failAppend) { failAppend = false; throw new Error('response lost after commit'); }
      } else if (method === 'POST' && match[2] === 'steer') {
        if (item?.allowLocalEditOnce) return { ok: true, json: async () => ({
          ...serverSnapshot(), queued: true, steerDeclinedReason: 'local_edit_policy_mismatch',
          steerDeclinedMessage: declinedMessage,
        }) };
        server = server.filter((entry) => entry.id !== itemId);
      } else if (method === 'DELETE') {
        if (editLock && (!itemId || itemId === editLock.itemId)) {
          check(body?.lockToken === editLock.lockToken, 'atomic edited delete includes own lock token');
          editLock = null;
        }
        server = itemId ? server.filter((entry) => entry.id !== itemId) : [];
        if (!itemId) collapsed = false;
      } else if (method === 'PATCH') {
        if (body.prompt !== undefined && failSave) {
          failSave = false;
          return { ok: false, status: 503, json: async () => ({ error: 'offline save' }) };
        }
        if (body.editLock) {
          check(body.lockToken, 'lock token required');
          if (editLock && editLock.lockToken !== body.lockToken) return {
            ok: false, status: 409, json: async () => ({ error: '编辑锁已失效，其他窗口正在编辑' }),
          };
          editLock = body.editLock === 'release' ? null : {
            itemId, memberId: 'member', lockToken: body.lockToken, expiresAt: new Date(Date.now() + 45000).toISOString(),
          };
        }
        if (body.prompt !== undefined) item.prompt = body.prompt;
        if (body.targetIndex !== undefined) {
          server.splice(server.indexOf(item), 1);
          server.splice(body.targetIndex, 0, item);
        }
        if (body.queueCollapsed !== undefined) collapsed = body.queueCollapsed;
      }
      const data = serverSnapshot();
      return { ok: true, json: async () => data };
    };
    const reset = (adapter, count = 9) => {
      state.hosts = [{ hostId: 'queue-host', adapterType: adapter, online: true }];
      state.sessions = [{ sessionId: 'queue-session', hostId: 'queue-host' }];
      state.activeSessionId = 'queue-session';
      server = Array.from({ length: count }, (_, i) => make('q' + (i + 1)));
      editLock = null;
      collapsed = false;
      state.queuedTurns = [make('other', 'other-session')];
      state.editingQueueItemId = null;
      state.queueEditDraft = '';
      state.queueCollapsed = false;
      state.streamingTurnId = 'queue-busy';
      state.sendingTurn = false;
      state.pendingApproval = null;
      state.pendingAttachments = [];
      state.pendingReplyTo = null;
      state.messages = [];
      timelineMessages = [];
      q('#prompt-input').value = 'Next prompt';
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      renderStreamingControls();
      renderApproval();
    };
    function checkLayout() {
      check(document.documentElement.scrollWidth <= innerWidth, 'no document overflow');
      for (const selector of ['.queue-banner', '.queue-header', '.queue-item', '.queue-item-actions']) {
        for (const el of document.querySelectorAll(selector)) {
          check(el.scrollWidth <= el.clientWidth + 1, selector + ' has no horizontal overflow');
        }
      }
      for (const el of document.querySelectorAll('.queue-mini-btn, button.queue-item-quote')) {
        if (el.getClientRects().length) check(el.getBoundingClientRect().height >= 30, 'touch target height');
      }
    }
    function checkToggle(collapsed) {
      const label = collapsed ? '展开' : '收起';
      const toggle = q('.queue-header button[aria-controls="queue-list"]');
      check(toggle?.textContent === label, 'toggle has a plain text label: ' + label);
      check(toggle.getAttribute('aria-label') === label + '队列'
        && toggle.getAttribute('aria-expanded') === String(!collapsed)
        && document.getElementById(toggle.getAttribute('aria-controls'))?.hidden === collapsed, 'toggle accessible state');
      const svg = toggle.querySelector('svg[aria-hidden="true"]');
      const points = collapsed ? '6 9 12 15 18 9' : '18 15 12 9 6 15';
      check(svg?.namespaceURI === 'http://www.w3.org/2000/svg'
        && svg.querySelector('polyline')?.getAttribute('points') === points, 'toggle uses a decorative chevron: ' + label);
      const range = document.createRange();
      range.selectNodeContents(toggle.lastChild);
      const [text] = range.getClientRects();
      const icon = svg.getBoundingClientRect();
      const bounds = toggle.getBoundingClientRect();
      check(range.getClientRects().length === 1 && icon.width === 14 && icon.height === 14
        && icon.left >= bounds.left && text.right <= bounds.right
        && Math.abs(text.left - icon.right - 4) <= 1
        && Math.abs((icon.top + icon.bottom - text.top - text.bottom) / 2) <= 1, 'toggle icon and label fit on one centered row');
    }
    async function measure() {
      const banner = q('#queue-banner');
      const list = q('.queue-list');
      check(list.clientHeight <= (${viewport} < 640 ? 200 : 224), 'expanded list height limit');
      check(list.scrollHeight > list.clientHeight, 'nine entries must scroll internally');
      checkLayout();
      check(q('.queue-item-text').clientWidth >= (innerWidth < 640 ? 150 : 100), 'message text remains readable');
      check(parseFloat(getComputedStyle(q('.queue-header')).fontSize) >= (innerWidth < 769 ? 12 : 12.5), 'readable header type');
      check(parseFloat(getComputedStyle(banner).borderTopWidth) >= 1
        && parseFloat(getComputedStyle(banner).borderTopLeftRadius) > 0, 'rounded card border');
      const header = q('.queue-header').getBoundingClientRect();
      checkToggle(false);
      const beforeCollapse = requests.length;
      await click('收起队列');
      checkLayout();
      checkToggle(true);
      check(q('.queue-list').hidden && banner.getBoundingClientRect().height <= 52
        && q('.queue-header').getBoundingClientRect().height === header.height, 'collapsed single-row height');
      const shortcut = q('.queue-header [aria-label="立即插队第 1 条"]');
      check(shortcut?.textContent === '插队' && !shortcut.disabled
        && !q('.queue-header [aria-label="清空当前会话队列"]'), 'collapsed shortcut replaces clear');
      checkSteerType(shortcut);
      const arrow = shortcut.querySelector('svg[aria-hidden="true"] path')?.getAttribute('d');
      check(arrow, 'collapsed shortcut uses a decorative SVG arrow');
      check(q('.queue-preview').clientWidth >= 35, 'next message has visible preview space');
      check(q('.queue-preview').textContent.includes('#1') && q('.queue-preview').textContent.includes('Alex')
        && q('.queue-preview').textContent.includes('1 个附件'), 'next message context');
      const collapse = requests.slice(beforeCollapse).at(-1);
      check(collapse?.method === 'PATCH' && collapse.url === queuePath
        && collapse.body?.queueCollapsed === true && Object.keys(collapse.body).length === 1, 'collapse saved on server');
      renderQueueBanner();
      check(q('.queue-list').hidden && q('.queue-header .queue-mini-btn-accent svg path')?.getAttribute('d') === arrow,
        'collapse and shortcut icon survive rerender');
      await click('展开队列');
      checkToggle(false);
      check(!q('.queue-list').hidden && q('.queue-header').getBoundingClientRect().height === header.height, 'expand restores list only');
      const actions = document.querySelectorAll('.queue-item-actions .queue-mini-btn-accent');
      check(actions.length === server.length && [...actions].every((action) => action.textContent === '立即插队'
        && action.querySelector('svg[aria-hidden="true"] path')?.getAttribute('d') === arrow), 'each queue item uses the same steer icon');
    }
    function checkSteerType(button) {
      const size = parseFloat(getComputedStyle(button).fontSize);
      check(innerWidth <= 768 ? size >= 12 : size === 12.5, 'readable steer action type');
    }
    function checkSingle() {
      const row = q('.queue-item');
      check(!row.querySelector('.queue-drag-handle') && row.querySelectorAll('.queue-item-actions button').length === 3
        && row.querySelector('.queue-item-badge').textContent === '#1', 'single item omits sorting controls');
      for (const label of ['立即插队第 1 条', '编辑第 1 条', '移出队列第 1 条']) {
        const action = row.querySelector('[aria-label="' + label + '"]');
        check(action && !action.disabled, 'enabled single item action ' + label);
      }
      checkSteerType(row.querySelector('[aria-label="立即插队第 1 条"]'));
      const text = q('.queue-item-text');
      const style = getComputedStyle(text);
      check(style.whiteSpace !== 'nowrap' && style.webkitLineClamp === '2'
        && Math.abs(text.clientHeight - parseFloat(style.lineHeight) * 2) <= 1
        && text.scrollHeight > text.clientHeight && text.title === text.textContent, 'single item clamps long text to two readable lines');
      checkLayout();
    }
    try {
      for (const currentTheme of ['tech', 'business', 'playful']) {
        document.documentElement.dataset.theme = currentTheme;
        for (const adapter of ['dsh', 'copilot-cli']) {
          reset(adapter);
          await measure();
          reset(adapter, 1);
          server[0].prompt = 'Long queued text with a very long token ' + 'x'.repeat(240);
          handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
          checkSingle();
        }
      }
      reset('copilot-cli', 2);
      state.messagePaging = { hasMore: false, nextBeforeCursor: null, loading: false, hasNewer: false, viewingOlder: false };
      const longQuote = '结论：' + '需要调整的内容'.repeat(24);
      server[0].prompt = '搞起';
      server[0].replyTo.excerpt = longQuote;
      server[0].attachments = [];
      const legacyItemId = 'legacy-item-' + ${viewport};
      const legacyRow = '[data-queue-id="' + legacyItemId + '"]';
      server[1].id = legacyItemId;
      server[1].prompt = '嗯 都改一下';
      server[1].replyTo = { messageId: 'legacy-quote' };
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      const firstQuote = q('[data-queue-id="q1"] .queue-item-quote');
      const quoteStyle = getComputedStyle(firstQuote);
      check(firstQuote.title === '↩ Alex：' + longQuote && quoteStyle.whiteSpace === 'nowrap'
        && quoteStyle.textOverflow === 'ellipsis' && firstQuote.scrollWidth > firstQuote.clientWidth
        && q('[data-queue-id="q1"] .queue-item-text').textContent === '搞起', 'stored quote ellipsis, full tooltip and separate short reply');
      check(q(legacyRow + ' .queue-item-quote').textContent === '↩ 引用消息', 'legacy quote can render before history loads');
      await click('编辑第 2 条');
      const legacyEditor = q('.queue-edit-input');
      timelineMessages = [{
        messageId: 'legacy-quote', role: 'assistant', senderName: '助手',
        content: '## **结论**：先修复队列 <img src=x onerror=alert(1)>',
      }];
      await loadMessages('queue-session');
      const legacyQuote = q(legacyRow + ' .queue-item-quote');
      check(q('.queue-edit-input') === legacyEditor && legacyEditor.value === '嗯 都改一下',
        'loading history keeps the same queued draft editor');
      check(!q('.queue-item-editing .queue-edit-context'), 'zero attachments have no edit metadata');
      check(legacyQuote.title === '↩ 助手：结论：先修复队列' && legacyQuote.childElementCount === 0,
        'history resolves the legacy quote to text only: ' + legacyQuote.title);
      const sourceMessage = q('.msg-row[data-message-id="legacy-quote"]');
      let scrolledTo;
      check(sourceMessage, 'quote source rendered in timeline');
      sourceMessage.scrollIntoView = (options) => { scrolledTo = options; };
      const beforeJump = requests.length;
      legacyQuote.click();
      check(sourceMessage.classList.contains('is-jump-highlight') && scrolledTo?.block === 'center'
        && requests.length === beforeJump && q('.queue-edit-input') === legacyEditor,
        'quote jumps to and highlights the source without changing the queue or editor');
      await click('取消编辑');

      reset('copilot-cli');
      check(q('[aria-label="上移第 1 条"]').disabled, 'first move up disabled');
      check(q('[aria-label="下移第 9 条"]').disabled, 'last move down disabled');
      await click('上移第 3 条');
      check(server[1].id === 'q3' && state.queuedTurns[0].id === 'other', 'move up scoped');
      await click('置顶第 3 条');
      check(server[0].id === 'q2', 'move to top');
      const handle = q('.queue-drag-handle');
      const transfer = new DataTransfer();
      handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
      check(q('.queue-item').classList.contains('dragging'), 'drag feedback');
      renderQueueBanner();
      check(q('.queue-drag-handle') === handle, 'realtime render preserves active native drag');
      const target = q('.queue-list').lastElementChild;
      const bounds = target.getBoundingClientRect();
      target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: bounds.bottom - 1 }));
      check(target.classList.contains('queue-drop-after'), 'drag insertion line');
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer, clientY: bounds.bottom - 1 }));
      await settle();
      check(server.at(-1).id === 'q2' && state.queuedTurns[0].id === 'other', 'drag reorder scoped');

      reset('copilot-cli');
      await click('编辑第 1 条');
      check(document.activeElement === q('.queue-edit-input'), 'editor autofocus');
      check(q('.queue-item-editing .queue-item-quote').textContent === '↩ Alex：Stored quote excerpt'
        && q('.queue-item-editing .queue-edit-context').textContent === '1 个附件（保持不变）', 'edit retains stored quote and nonzero attachment count');
      const editorTextStyle = getComputedStyle(q('.queue-item-editing .queue-item-text'));
      check(editorTextStyle.display === 'block' && editorTextStyle.overflow === 'visible'
        && editorTextStyle.webkitLineClamp === 'none', 'inline editor is not clamped');
      check([...document.querySelectorAll('.queue-drag-handle')].every((el) => !el.draggable), 'editing disables drag');
      check(q('.queue-preview').textContent.includes('暂停'), 'editing pause notice');
      const input = q('.queue-edit-input');
      input.value = 'Saved inline draft';
      input.dispatchEvent(new Event('input'));
      input.setSelectionRange(3, 7);
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      check(q('.queue-edit-input') === input && input.value === 'Saved inline draft' && document.activeElement === input
        && input.selectionStart === 3 && input.selectionEnd === 7, 'draft focus and selection survive realtime rerender');
      const editingQueue = server;
      server = server.slice(0, 1);
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      check(q('.queue-edit-input') === input && !q('.queue-item .queue-drag-handle')
        && !q('[aria-label="下移第 1 条"]'), 'live editor survives transition to a single item without sorting controls');
      server = editingQueue;
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      check(document.activeElement === input && input.selectionStart === 3 && input.selectionEnd === 7
        && q('.queue-drag-handle').draggable === false && q('[aria-label="下移第 1 条"]').disabled,
        'multi-item editing restores disabled sorting without replacing the editor');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
      check(state.editingQueueItemId === 'q1', 'IME Enter does not save');
      const newline = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(newline);
      check(!newline.defaultPrevented && state.editingQueueItemId === 'q1', 'Shift Enter allows newline');
      failSave = true;
      await click('保存排队消息');
      check(input.value === 'Saved inline draft' && q('#queue-edit-error').textContent.includes('保存失败'), 'failed save retains draft');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
      await settle();
      check(server[0].prompt === 'Saved inline draft' && server[0].replyTo.messageId === 'quoted'
        && server[0].attachments.length === 1 && state.editingQueueItemId === null, 'save releases server lock and preserves payload');
      check(requests.filter((entry) => entry.body?.editLock).every((entry) =>
        entry.body.lockToken === requests.find((entry) => entry.body?.editLock).body.lockToken), 'same per-window token on lock calls');

      reset('dsh');
      await click('编辑第 2 条');
      q('.queue-edit-input').value = '  ';
      await click('保存排队消息');
      check(q('.queue-edit-input').getAttribute('aria-invalid') === 'true'
        && q('#queue-edit-error').textContent, 'empty text without attachments rejected');
      q('.queue-edit-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await settle();
      check(state.editingQueueItemId === null && editLock === null && server[0].id === 'q1', 'Escape releases lock without browser dispatch');
      await click('编辑第 1 条');
      q('.queue-edit-input').value = '';
      await click('保存排队消息');
      check(server[0].prompt === '' && server[0].attachments.length === 1, 'attachment-only edit allowed');
      await click('编辑第 1 条');
      const lostInput = q('.queue-edit-input');
      lostInput.value = 'Recoverable draft';
      lostInput.dispatchEvent(new Event('input'));
      editLock = { ...editLock, lockToken: 'different-window' };
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      await click('保存排队消息');
      check(lostInput.value === 'Recoverable draft' && q('#queue-edit-error').textContent.includes('锁已失效'), 'lost lock explicitly preserves draft');
      await click('取消编辑');
      check(alerts.at(-1).includes('释放编辑锁失败'), 'lost-lock release failure is reported');
      editLock = null;
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      await click('编辑第 1 条');
      check(q('.queue-edit-input').value === 'Recoverable draft', 'cancelled/lost draft recoverable on re-edit');
      editLock = null;
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      await click('保存排队消息');
      check(state.editingQueueItemId === null && server[0].prompt === 'Recoverable draft', 'save reacquires expired lock without losing draft');
      await click('编辑第 1 条');
      await click('移出队列第 1 条');
      check(state.editingQueueItemId === null && !server.some((item) => item.id === 'q1'), 'remove releases edited item lock');
      await click('编辑第 1 条');
      const consumedInput = q('.queue-edit-input');
      consumedInput.value = 'Draft after another window consumed the expired item';
      consumedInput.dispatchEvent(new Event('input'));
      server.shift();
      editLock = null;
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      check(q('.queue-edit-input') === consumedInput && consumedInput.value.includes('Draft after'),
        'consumed item snapshot retains attached live draft editor');
      await click('取消编辑');
      for (const adapter of ['dsh', 'copilot-cli']) {
        reset(adapter);
        const beforeItemSteer = requests.length;
        await click('立即插队第 2 条', { icon: true });
        check(requests.slice(beforeItemSteer).some(({ method, url }) => method === 'POST' && url === queuePath + '/q2/steer')
          && server[0].id === 'q1' && !server.some((item) => item.id === 'q2'), 'expanded icon steers only the selected item');
        reset(adapter);
        await click('收起队列');
        const shortcut = () => q('.queue-header [aria-label="立即插队第 1 条"]');
        editLock = { itemId: 'q1', lockToken: 'different-window', expiresAt: new Date(Date.now() + 45000).toISOString() };
        handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
        check(shortcut().disabled, 'remote editor disables collapsed shortcut');
        editLock = null;
        handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
        if (adapter === 'copilot-cli') {
          state.sessions[0].dshSessionId = 'desktop';
          state.hosts[0].workspaceTree = [{ sessions: [{ sessionId: 'desktop' }] }];
          renderQueueBanner();
          check(shortcut().disabled, 'readonly watch disables collapsed shortcut');
          delete state.sessions[0].dshSessionId;
          renderQueueBanner();
        }
        const beforeSteer = requests.length;
        await click('立即插队第 1 条', { icon: true });
        check(requests.slice(beforeSteer).some(({ method, url }) => method === 'POST' && url === queuePath + '/q1/steer')
          && server[0].id === 'q2' && q('.queue-list').hidden, 'collapsed shortcut steers head without expanding');
        q('#prompt-input').value = 'New prompt expands queue';
        q('#composer-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await settle();
        check(!q('.queue-list').hidden && q('.queue-list').lastElementChild.textContent.includes('New prompt expands queue'),
          'composer append expands queue and renders new message');
      }

      for (const [role, label] of [
        [{ sessionRole: 'project_coordinator' }, 'Project Lead'],
        [{ isSuperMaster: true, sessionRole: 'super_master', title: 'Super Master' }, '赛博智囊'],
        [{ title: 'Release notes' }, 'Release notes'],
      ]) {
        reset('copilot-cli', 2);
        Object.assign(state.sessions[0], role);
        server[0].allowLocalEditOnce = true;
        handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
        await click('立即插队第 1 条');
        check(q('.turn-rail-preview-idx')?.textContent === label, 'declined Steer identifies the current role: ' + label);
        const reason = q('.turn-rail-preview-text');
        check(reason?.textContent === declinedMessage && reason.getClientRects().length
          && reason.scrollWidth <= reason.clientWidth + 1, 'shows the complete backend reason without horizontal clipping');
        check(q('[data-queue-id="q1"] .queue-item-local-edit')?.textContent === '本轮本机执行'
          && !q('[data-queue-id="q2"] .queue-item-local-edit'), 'only the one-time grant is labelled');
        checkLayout();
      }

      reset('copilot-cli');
      window.confirm = () => false;
      await click('清空当前会话队列');
      check(server.length === 9, 'clear requires confirmation');
      window.confirm = () => true;
      const beforeClear = requests.length;
      await click('清空当前会话队列');
      check(server.length === 0 && state.queuedTurns.length === 1
        && requests.length === beforeClear + 1 && requests.at(-1).method === 'DELETE'
        && requests.at(-1).url === queuePath, 'clear is atomic and session scoped');

      reset('copilot-cli');
      failAppend = true;
      q('#prompt-input').value = 'Retry this';
      q('#composer-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      check(q('#prompt-input').value === 'Retry this' && alerts.at(-1).includes('已保留'), 'failed append preserves composer');
      q('#composer-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await settle();
      const appends = requests.filter((entry) => entry.method === 'POST' && entry.url.endsWith('/queue'));
      check(appends.at(-1).body.clientItemId === appends.at(-2).body.clientItemId
        && server.length === 10 && q('#prompt-input').value === '', 'unknown outcome retry is idempotent');
      const showPause = () => handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: {
        ...serverSnapshot(), queuePaused: { interruptedTurnId: 'interrupted', reason: 'native_context' },
      } });
      showPause();
      check(q('.queue-paused-info')?.textContent.includes('重建上下文'), 'a pre-send rejection is not a mid-turn interruption');
      q('#queue-banner [data-queue-recover="resume_interrupted"]').click();
      await settle();
      showPause();
      check(q('#queue-banner [role="alert"]')?.textContent.includes('Still waiting for an active turn'),
        'a rejected recovery stays visible when the same pause is rendered again');
      checkLayout();
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: {
        ...serverSnapshot(), queuePaused: { interruptedTurnId: 'needs-page', reason: 'native_context', canResume: false },
      } });
      check(!q('#queue-banner [role="alert"]'), 'a new pause must not inherit an old recovery error');
      check(!q('[data-queue-recover="resume_interrupted"]') && q('[data-queue-recover="skip_and_continue"]'),
        'a missing execution-only snapshot requires resubmission, not blind continuation');
      state.messages = [
        { messageId: 'm-old-paused', turnId: 'old-paused', role: 'system', status: 'failed', content: 'Historical paused notice',
          recoveryMeta: { interruptedTurnId: 'old-paused', reason: 'native_context', canResume: true, paused: true } },
        { messageId: 'm-active-paused', turnId: 'active-paused', role: 'system', status: 'failed', content: 'Current paused notice',
          recoveryMeta: { interruptedTurnId: 'active-paused', reason: 'native_context', canResume: true, paused: true } },
        { messageId: 'm-unpaused-fail', turnId: 'unpaused-fail', role: 'system', status: 'failed', content: 'Empty-queue failure',
          recoveryMeta: { interruptedTurnId: 'unpaused-fail', reason: 'mid_turn', canResume: true, paused: false } },
      ];
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: {
        ...serverSnapshot(), queuePaused: { interruptedTurnId: 'active-paused', reason: 'native_context' }, recoveredTurnIds: [],
      } });
      check(document.querySelectorAll('#messages [data-queue-recover="resume_interrupted"]').length === 1
        && document.querySelectorAll('#messages [data-queue-recover="skip_and_continue"]').length === 1,
        'only the currently paused failure renders transcript recovery buttons');
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: {
        ...serverSnapshot(), queuePaused: null, recoveredTurnIds: ['active-paused'],
      } });
      check(document.querySelectorAll('#messages [data-queue-recover="skip_and_continue"]').length === 0
        && document.querySelectorAll('#messages [data-queue-recover="resume_interrupted"]').length === 1
        && q('#messages').textContent.includes('Historical paused notice')
        && q('#messages').textContent.includes('Current paused notice'),
        'clearing pause hides stale paused buttons while keeping notice text and unrecovered empty-queue resume');
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: {
        ...serverSnapshot(), queuePaused: null, recoveredTurnIds: ['active-paused', 'unpaused-fail'],
      } });
      check(document.querySelectorAll('#messages [data-queue-recover]').length === 0,
        'recovered empty-queue failures also hide their resume button');
      state.messages = [];
      handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
      state.sessions[0].dshSessionId = 'desktop';
      state.hosts[0].workspaceTree = [{ sessions: [{ sessionId: 'desktop' }] }];
      renderQueueBanner();
      check([...q('#queue-banner').querySelectorAll('button:not(.queue-item-quote)')].every((button) => button.disabled), 'readonly watch cannot mutate queue');
      return { viewport: innerWidth, themes: 3, adapters: 2, interactions: 'passed' };
    } finally {
      if (state.editingQueueItemId) {
        q('.queue-edit-input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
      }
      window.fetch = originalFetch;
      window.alert = originalAlert;
      window.confirm = originalConfirm;
      Object.assign(state, snapshot);
      renderSessions();
      q('#prompt-input').value = prompt;
      if (theme) document.documentElement.dataset.theme = theme;
      else delete document.documentElement.dataset.theme;
      renderQueueBanner();
    }
  })()`);
  assert.equal(result.interactions, 'passed');
  console.log(`[verify-web-mobile] Queue ${viewport}px: 3 themes, both adapters, two-line single item, collapsed steer, auto-expand, scrolling, sorting, locks, drafts, atomic clear and retry verified.`);
}

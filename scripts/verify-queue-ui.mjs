import assert from 'node:assert/strict';

export async function verifyQueueUi(evaluate, viewport) {
  const result = await evaluate(`(async () => {
    const { state, renderQueueBanner, renderStreamingControls, renderApproval, handleHubEvent, renderSessions, renderMessages, loadMessages } = layoutFixture;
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
      'pendingAttachments', 'pendingReplyTo', 'messages', 'selectedModel', 'executionMode',
      'messageModelRecovery', 'messagePaging', 'loadMessagesSeq'];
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
    let queuePaused = null;
    let messageOnlyHistory = null;
    let modelCatalog = null;
    let failAppend = false;
    let failSave = false;
    const appended = new Map();
    const make = (id, sessionId = 'queue-session') => ({
      id, sessionId, prompt: 'A complete queued message ' + id + ' with enough text to test truncation',
      attachments: id === 'q1' ? [{ attachmentId: 'image' }] : [],
      replyTo: id === 'q1' ? { messageId: 'quoted', senderName: 'Alex' } : null,
    });
    const serverSnapshot = () => ({
      sessionId: 'queue-session', queuedTurns: server.map((item) => ({ ...item })),
      editLock, queueVersion: ++revision, queueCollapsed: collapsed,
      ...(!messageOnlyHistory ? { queuePaused } : {}),
    });
    window.alert = (message) => alerts.push(message);
    window.fetch = async (url, options = {}) => {
      const requestUrl = String(url);
      const method = options.method || 'GET';
      if (requestUrl === '/api/hosts') return {
        ok: true, json: async () => ({ hosts: [{ ...state.hosts[0], modelRecoveryCatalog: modelCatalog }] }),
      };
      if (method === 'GET' && requestUrl.split('?', 1)[0] === sessionPath + '/messages') return {
        ok: true, json: async () => ({
          messages: messageOnlyHistory || [], session: state.sessions[0],
          ...(messageOnlyHistory ? { messageModelRecovery: queuePaused ? { ...queuePaused, queueVersion: revision } : null } : {}),
        }),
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
        check(body.action === 'resume_with_model' && body.turnId === queuePaused?.interruptedTurnId
          && body.model === 'new-model', 'one-shot model and exact turn reach recover API');
        queuePaused = null;
      } else if (method === 'POST' && !itemId) {
        if (!appended.has(body.clientItemId)) {
          appended.set(body.clientItemId, true);
          server.push({ ...body, id: body.clientItemId, sessionId: 'queue-session' });
          collapsed = false;
        }
        if (failAppend) { failAppend = false; throw new Error('response lost after commit'); }
      } else if (method === 'POST' && match[2] === 'steer') {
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
      if (itemId === 'recover') data.queuePaused = queuePaused;
      return { ok: true, json: async () => data };
    };
    const reset = (adapter, count = 9) => {
      state.hosts = [{ hostId: 'queue-host', adapterType: adapter, online: true, models: ['original-preference'] }];
      state.sessions = [{ sessionId: 'queue-session', hostId: 'queue-host' }];
      state.activeSessionId = 'queue-session';
      server = Array.from({ length: count }, (_, i) => make('q' + (i + 1)));
      editLock = null;
      collapsed = false;
      queuePaused = null;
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
      for (const el of document.querySelectorAll('.queue-mini-btn')) {
        if (el.getClientRects().length) check(el.getBoundingClientRect().height >= 30, 'touch target height');
      }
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
      const beforeCollapse = requests.length;
      await click('收起队列');
      checkLayout();
      check(q('.queue-list').hidden && banner.getBoundingClientRect().height <= 52
        && q('.queue-header').getBoundingClientRect().height === header.height, 'collapsed single-row height');
      const shortcut = q('.queue-header [aria-label="立即插队第 1 条"]');
      check(shortcut?.textContent === '插队' && !shortcut.disabled
        && !q('.queue-header [aria-label="清空当前会话队列"]'), 'collapsed shortcut replaces clear');
      checkSteerType(shortcut);
      const arrow = shortcut.querySelector('svg[aria-hidden="true"] path')?.getAttribute('d');
      check(arrow, 'collapsed shortcut uses a decorative SVG arrow');
      check(q('[aria-controls="queue-list"]').getAttribute('aria-expanded') === 'false', 'collapsed aria state');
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
      state.sessions[0].dshSessionId = 'desktop';
      state.hosts[0].workspaceTree = [{ sessions: [{ sessionId: 'desktop' }] }];
      renderQueueBanner();
      check([...q('#queue-banner').querySelectorAll('button')].every((button) => button.disabled), 'readonly watch cannot mutate queue');
      for (const isSuperMaster of [false, true]) {
        reset('copilot-cli', 2);
        state.sessions[0].isSuperMaster = isSuperMaster;
        state.streamingTurnId = null;
        state.selectedModel = 'original-preference';
        queuePaused = { pausedAt: '2026-12-14T01:00:00Z', interruptedTurnId: 't_failed', failedModel: 'old-model',
          canChangeModel: true, reason: 'model_recovery' };
        state.messages = [
          { role: 'user', turnId: 't_failed', messageId: 'm_input', content: 'Original request' },
          { role: 'system', status: 'failed', turnId: 't_stale', messageId: 'm_stale', content: 'Old failure' },
          { role: 'system', status: 'failed', turnId: 't_failed', messageId: 'm_error',
            content: 'Execution failed: Model "old-model" is not available.' },
        ];
        handleHubEvent({ type: 'session.queue.updated', sessionId: 'queue-session', payload: serverSnapshot() });
        renderMessages();
        const action = '[data-queue-recover="resume_with_model"]';
        const messageAction = q('.system-event-actions ' + action);
        const queueAction = q('#queue-banner ' + action);
        check(messageAction && queueAction && document.querySelectorAll('.system-event-actions ' + action).length === 1,
          'only the exact paused failure has a recovery action, from message and queue');
        modelCatalog = { source: 'fallback', models: ['new-model'], disabled: ['blocked-model'] };
        (isSuperMaster ? messageAction : queueAction).click();
        await settle();
        const dialog = q('.queue-model-dialog[open]');
        check(dialog, 'model picker opens from the selected entry point');
        const picker = dialog.querySelector('select');
        check(dialog.open && picker.disabled && picker.textContent.includes('静态候选') && picker.textContent.includes('策略禁用'),
          'static and policy-disabled entries are distinguished and cannot run');
        modelCatalog = { ...modelCatalog, source: 'live' };
        dialog.querySelectorAll('button')[1].click();
        await settle();
        check(!picker.disabled && picker.textContent.includes('实时目录') && dialog.textContent.includes('仅用于本次恢复'),
          'refresh shows live candidates and one-shot scope');
        check(dialog.getBoundingClientRect().width <= innerWidth - 16 && dialog.scrollWidth <= dialog.clientWidth + 1,
          'recovery dialog fits the viewport without overflow');
        picker.value = 'new-model';
        picker.dispatchEvent(new Event('change'));
        const confirmModel = dialog.querySelector('.queue-recover-btn-primary');
        confirmModel.click();
        confirmModel.click();
        await settle();
        check(!dialog.open, 'successful recovery closes the dialog: ' + dialog.textContent);
        check(server.length === 2 && state.selectedModel === 'original-preference', 'later items and preference stay unchanged');
        check(requests.filter((r) => r.url === queuePath + '/recover').length === (isSuperMaster ? 2 : 1),
          'double-click submits once');
      }
      reset('copilot-cli', 0);
      state.streamingTurnId = null;
      const shortPrompt = 'Check item two.';
      messageOnlyHistory = [
        { role: 'assistant', messageId: 'm_long', seq: 1, content: 'Synthetic long answer. '.repeat(60) },
        { role: 'system', status: 'failed', turnId: 't_old', messageId: 'm_old', seq: 2, content: 'Historical failure' },
        { role: 'user', turnId: 't_quoted', messageId: 'm_short', seq: 3, content: shortPrompt,
          replyToMessageId: 'm_long', replyToMeta: { messageId: 'm_long', preview: 'Synthetic long answer.' } },
        { role: 'system', status: 'failed', turnId: 't_quoted', messageId: 'm_duplicate', seq: 4, content: 'Duplicate card' },
        { role: 'system', status: 'failed', turnId: 't_quoted', messageId: 'm_quoted_failure', seq: 5,
          content: 'Model "gemini-4-carbon" is not available.' },
      ];
      queuePaused = { pausedAt: '2026-12-14T01:00:00Z', interruptedTurnId: 't_quoted', failureMessageId: 'm_quoted_failure',
        failedModel: 'gemini-4-carbon', canChangeModel: true, reason: 'model_recovery' };
      await loadMessages('queue-session');
      check(q('#queue-banner').classList.contains('hidden'), 'no queue controls are needed for a lone failure');
      check(document.querySelectorAll('.system-event-actions').length === 1,
        'the exact failure receipt is actionable without a queue snapshot, not historical or duplicate cards');
      const card = q('.system-event-actions');
      check(card.closest('.system-event-row').textContent.includes('gemini-4-carbon'), 'correct failure card');
      card.querySelector('[data-queue-recover="resume_with_model"]').click();
      await settle();
      const dialog = q('.queue-model-dialog[open]');
      check(dialog && !dialog.querySelector('select').disabled, 'message-only recovery can pick a live model after reload');
      dialog.querySelector('select').value = 'new-model';
      dialog.querySelector('select').dispatchEvent(new Event('change'));
      dialog.querySelector('.queue-recover-btn-primary').click();
      await settle();
      check(!dialog.open && !q('.system-event-actions'), 'completed recovery hides the actions on retained history');
      card.querySelector('[data-queue-recover="skip_and_continue"]').click();
      await settle();
      check(requests.filter((r) => r.url === queuePath + '/recover').length === 3, 'a stale card cannot submit a skip');
      const quoted = state.messages.find(({ messageId }) => messageId === 'm_short');
      check(quoted?.content === shortPrompt && quoted.replyToMessageId === 'm_long', 'reload preserves the exact short input and quote ID');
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
  console.log(`[verify-web-mobile] Queue ${viewport}px: both adapters, layouts, queue controls, and one-shot model recovery from message and queue verified.`);
}

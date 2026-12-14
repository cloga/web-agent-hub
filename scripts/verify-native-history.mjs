import { annotateGitHubPrompt } from '../adapters/shared/githubAuth.mjs';
import { formatAttachmentPromptPrefix } from '../adapters/shared/attachments.mjs';
import { toolPolicyPrompt } from '../adapters/shared/policy.mjs';

export async function verifyNativeHistory(evaluate, appJs, queueJs) {
  const prompt = 'Organize the three samples.';
  const upload = (turnId, names = ['alpha', 'beta', 'gamma']) => formatAttachmentPromptPrefix(names.map((name) =>
    ({ filename: `${name}.txt`, localPath: `/example/.hub-uploads/${turnId}/${name}.txt` })));
  const header = upload('t_turn_one')
    + '[用户引用了本会话更早的一条消息（messageId=quote，发送者=助手）]\n> Earlier response\n\n[用户当前回复]\n';
  const annotate = (text) => annotateGitHubPrompt(text, { profileId: 'default' }, { env: {} });
  const marked = annotate(header + prompt);
  const named = annotateGitHubPrompt(header + prompt, { profileId: 'example-user' }, {
    homeDir: '/example-home', fsImpl: {
      realpathSync: (name) => name,
      readdirSync: () => [],
      lstatSync: () => { throw Object.assign(new Error('Synthetic path is absent'), { code: 'ENOENT' }); },
    },
  });
  const namedTail = named.slice((header + prompt).length);
  const cutoff = namedTail.indexOf('Active GH_CONFIG_DIR="') + 'Active GH_CONFIG_DIR="'.length + 12;
  const partialFrames = [40, 100, cutoff].map((length) => {
    const text = prompt + 'x'.repeat(3000 - header.length - prompt.length - length);
    return ['legacy partial suffix ' + length, text, (header + text + namedTail).slice(0, 3000).trimEnd()];
  });
  const dshWrapper = toolPolicyPrompt({ executionMode: 'readonly' }) + '\n\n[人类当前提问]\n';
  const source = appJs.replaceAll('bootstrap().catch((err) => showBootError(err && err.message));', `window.historyFixture = {
    state, loadMessages, loadEarlierMessages, connectRealtime, closeWebSocket, dispatchTurn,
  };`);
  await evaluate(`(async () => {
    const check = (condition, message) => { if (!condition) throw new Error('native-history: ' + message); };
    const text = ${JSON.stringify(prompt)}, marked = ${JSON.stringify(marked)}, prefix = ${JSON.stringify(header)};
    const sessionId = 'history-fixture', hostId = 'fixture-host';
    const session = { sessionId, hostId, title: 'History fixture' };
    const time = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
    const attachments = ['alpha', 'beta', 'gamma'].map((name) => ({
      id: name, filename: name + '.txt', contentType: 'text/plain', size: 2, url: '/fixtures/' + name,
    }));
    const quote = { role: 'assistant', messageId: 'quote', turnId: 'old', seq: 1, createdAt: time(0), content: 'Earlier response' };
    const user = { role: 'user', messageId: 'hub-user', turnId: 't_turn_one', seq: 2, createdAt: time(1), content: text,
      replyToMessageId: 'quote', replyToMeta: { messageId: 'quote', role: 'assistant', snippet: quote.content }, attachments };
    const reply = { role: 'assistant', messageId: 'hub-reply', turnId: user.turnId, seq: 3, createdAt: time(4), content: 'Samples organized.' };
    const native = { role: 'user', messageId: 'native-user', createdAt: time(2), content: marked };
    const nativeReply = { role: 'assistant', messageId: 'native-reply', createdAt: time(3), content: reply.content };
    let rows = [quote], older = [], writes = [], copied, app;
    const frame = document.createElement('iframe');
    frame.style.width = '390px';
    frame.style.height = '800px';
    const boot = async (refresh = false) => {
      await new Promise((resolve) => {
        frame.addEventListener('load', resolve, { once: true });
        if (refresh) frame.contentWindow.location.reload();
        else { frame.src = '/'; document.body.appendChild(frame); }
      });
      const win = frame.contentWindow;
      win.fetch = async (route, options = {}) => {
        if (options.method && options.method !== 'GET' && route !== '/api/pubsub/negotiate') writes.push(route);
        if (route.endsWith('/turns')) {
          const submitted = JSON.parse(options.body);
          check(submitted.prompt === text && submitted.replyToMessageId === 'quote' && submitted.attachments.length === 3,
            'original submission includes only the prompt, reply target and attachments');
          return new win.Response(JSON.stringify({ turnId: user.turnId, message: user }));
        }
        const messages = route.includes('&before=') ? older : rows;
        const hasMore = !route.includes('&before=') && older.length > 0;
        const data = route.endsWith('/queue') ? { sessionId, queuedTurns: [], queueVersion: 1 }
          : route === '/api/pubsub/negotiate' ? { mode: 'webpubsub', url: 'wss://fixture.invalid/' }
          : { session, messages, hasMore, nextBeforeCursor: hasMore ? rows[0]?.messageId : null };
        return new win.Response(JSON.stringify(data));
      };
      win.WebSocket = class extends win.EventTarget {
        static OPEN = 1;
        readyState = 1;
        constructor() { super(); win.queueMicrotask(() => this.dispatchEvent(new win.Event('open'))); }
        emit(data) { this.dispatchEvent(new win.MessageEvent('message', { data: JSON.stringify(data) })); }
        send(raw) {
          const command = JSON.parse(raw);
          if (command.type !== 'joinGroup') writes.push(command.type);
          win.queueMicrotask(() => this.emit({ type: 'ack', success: true, ackId: command.ackId }));
        }
        close() { this.readyState = 3; }
      };
      Object.defineProperty(win.navigator, 'clipboard', { configurable: true, value: {
        async writeText(value) { copied = value; },
      } });
      win.eval(${JSON.stringify(queueJs)});
      win.eval(${JSON.stringify(source)});
      app = win.historyFixture;
      Object.assign(app.state, { activeSessionId: sessionId, sessions: [session], selectedHostId: hostId,
        hosts: [{ hostId, online: true, adapterType: 'copilot-cli' }], member: { memberId: 'fixture', role: 'owner' } });
      await app.connectRealtime();
    };
    const replay = (messages, type = 'session.history', turnId = '') => {
      app.state.ws.emit({ type: 'message', from: 'group', group: 'session:' + sessionId, dataType: 'json',
        data: { type, sessionId, hostId, turnId, payload: type === 'session.history' ? { messages } : { message: messages[0] } } });
    };
    const users = () => [...frame.contentDocument.querySelectorAll('#messages .msg-row.user')];
    const verify = (label, expected = user) => {
      const found = users();
      check(found.length === 1, label + ': expected one user bubble, saw ' + found.length);
      check(found[0].dataset.messageId === user.messageId, label + ': Hub ID retained');
      check(app.state.messages.map((m) => m.messageId).join(',') === 'quote,hub-user,hub-reply', label + ': order');
      const canonical = app.state.messages[1];
      check(canonical.content === expected.content && canonical.replyToMessageId === 'quote'
        && canonical.attachments.map((file) => file.id).join(',') === 'alpha,beta,gamma', label + ': exact text, quote and three attachments');
      check(found[0].textContent.includes('Earlier response')
        && attachments.every((file) => found[0].textContent.includes(file.filename))
        && !found[0].textContent.includes('Host GitHub task context'), label + ': rendered quote, attachments and clean text');
    };
    try {
      await boot();
      await app.loadMessages(sessionId);
      await app.dispatchTurn({ prompt: text, attachments, replyTo: { messageId: 'quote', snippet: quote.content, role: 'assistant' } });
      rows = [quote, user, reply];
      replay([], 'turn.done', user.turnId);
      await app.loadMessages(sessionId);
      replay([native, nativeReply]);
      verify('old Worker with suffix');
      app.state.messages = [];
      await app.loadMessages(sessionId);
      replay([{ ...native, content: prefix + text }, nativeReply]);
      verify('old Worker without suffix');
      app.state.messages = [];
      await app.loadMessages(sessionId);
      replay([{ ...native, content: prefix + text, githubContextSanitized: true }, nativeReply]);
      verify('new Worker');
      replay([native, nativeReply]);
      verify('idempotent replay');
      users()[0].querySelector('.msg-action-copy').click();
      await Promise.resolve();
      check(copied === text, 'copied canonical text');
      users()[0].querySelector('.msg-action-reply').click();
      check(app.state.pendingReplyTo.messageId === user.messageId && app.state.pendingReplyTo.snippet === text,
        'quoted canonical text and identity');
      app.closeWebSocket();
      await boot(true);
      replay([native, nativeReply]);
      check(users().length === 1 && !users()[0].textContent.includes('Host GitHub task context'), 'clean before initial Hub page');
      users()[0].querySelector('.msg-action-copy').click();
      await Promise.resolve();
      check(!copied.includes('Host GitHub task context'), 'native-only copy is sanitized');
      users()[0].querySelector('.msg-action-reply').click();
      check(app.state.pendingReplyTo.snippet === text, 'native-only quote is sanitized');
      await app.loadMessages(sessionId);
      verify('native before Hub on refresh');
      check(app.state.pendingReplyTo.messageId === user.messageId, 'open reply target is remapped to the durable Hub row');
      await app.connectRealtime();
      replay([native], 'session.message');
      verify('reconnected live echo');
      await app.loadMessages(sessionId);
      verify('reconnected page');
      const sameText = { ...user, messageId: 'hub-second', turnId: 't_turn_two', seq: 4, createdAt: time(6), attachments: [attachments[2]] };
      rows = [quote, user, reply, sameText];
      await app.loadMessages(sessionId);
      replay([{ ...native, content: text, messageId: 'other-attachment', createdAt: time(7),
        attachments: [attachments[0]] }]);
      check(users().some((row) => row.dataset.messageId === 'other-attachment'), 'native user with another attachment is distinct');
      replay([native, nativeReply, { ...native, messageId: 'native-second', createdAt: time(7),
        content: ${JSON.stringify(annotate(upload('t_turn_two', ['gamma']) + prompt))} }]);
      check(users().map((row) => row.dataset.messageId).join(',') === 'hub-user,hub-second,other-attachment', 'distinct same-text turns retained');
      check(app.state.messages.find((message) => message.messageId === 'hub-second').attachments[0].id === 'gamma',
        'different attachments retained');
      const example = 'A code sample:\\n\`\`\`text\\n' + marked + '\\n\`\`\`';
      replay([{ ...native, content: example, messageId: 'sample', createdAt: time(50) },
        { ...native, content: example, messageId: 'sample-twice', createdAt: time(51) }]);
      check(app.state.messages.filter((m) => m.content === example).length === 2, 'distinct native-only turns preserve examples');
      for (const [label, originalText, projected] of [
        ['attachment only', '', ${JSON.stringify(annotate(header))}],
        ['attachment only without a quote', '', ${JSON.stringify(annotate(upload('t_turn_one') + '请查看并处理以上上传的文件。'))}],
        ['old DSH read-only', text, ${JSON.stringify(dshWrapper + marked)}],
        ['old DSH read-only without GitHub', text, ${JSON.stringify(dshWrapper + header + prompt)}],
        ...${JSON.stringify(partialFrames)},
        ['legacy trims the cutoff whitespace', 'w'.repeat(2999 - prefix.length) + ' more',
          (prefix + 'w'.repeat(2999 - prefix.length) + ' more').slice(0, 3000).trimEnd()],
        ['truncated original', 'y'.repeat(3100), (prefix + 'y'.repeat(3100)).slice(0, 3000)],
      ]) {
        app.state.messages = [];
        rows = [quote, { ...user, content: originalText }, reply];
        await app.loadMessages(sessionId);
        replay([{ ...native, content: projected }, nativeReply]);
        verify(label, rows[1]);
      }
      app.state.messages = [];
      rows = [quote, user, { ...sameText, seq: 3, createdAt: time(2) }, { ...reply, seq: 4, createdAt: time(9) }];
      await app.loadMessages(sessionId);
      replay([{ ...native, createdAt: time(5) },
        { ...native, messageId: 'native-queued-two', createdAt: time(10),
          content: ${JSON.stringify(annotate(upload('t_turn_two', ['gamma']) + prompt))} }]);
      check(users().map((row) => row.dataset.messageId).join(',') === 'hub-user,hub-second'
        && app.state.messages.find((m) => m.messageId === 'hub-user')._nativeUserMessageId === native.messageId,
        'queued same-text turns correlate with their own attachment paths, not submission time');
      app.state.messages = [];
      app.state.messagePaging = {};
      rows = [reply]; older = [quote, user];
      await app.loadMessages(sessionId);
      replay([native, nativeReply]);
      await app.loadEarlierMessages();
      verify('Hub row arrives from an earlier page');
      check(writes.join(',') === '/api/sessions/' + sessionId + '/turns',
        'only the deliberate send writes; history, reload, reconnect and paging never send: ' + writes.join(','));
    } finally { app?.closeWebSocket(); frame.remove(); }
  })()`);
  console.log('[verify-native-history] 390px: mixed versions, native/Hub ordering, reload, reconnect, paging, copy/quote and no replay sends verified.');
}

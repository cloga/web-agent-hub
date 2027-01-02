import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function loadPwaTtsModule({ withMarkdownRender = true } = {}) {
  const win = {};
  if (withMarkdownRender) {
    const mdSrc = fs.readFileSync(new URL('./markdown-render.js', import.meta.url), 'utf8');
    vm.runInNewContext(mdSrc, { window: win, document: { createElement: () => ({}) }, URL });
  }
  const src = fs.readFileSync(new URL('./pwa-tts.js', import.meta.url), 'utf8');
  vm.runInNewContext(src, { window: win, Blob, AbortController, setTimeout, clearTimeout });
  return win.HubPwaTts;
}

function createFixture(overrides = {}) {
  const HubPwaTts = loadPwaTtsModule({ withMarkdownRender: overrides.withMarkdownRender !== false });
  const context = { memberId: 'owner-1', sessionId: 'sess-1', canRead: true };
  const calls = [];
  const createdUrls = [];
  const revokedUrls = [];
  const states = [];
  const players = [];
  let urlSeq = 0;

  const createAudio = () => {
    const listeners = new Map();
    const player = {
      src: '',
      paused: false,
      playCalls: 0,
      pause() { this.paused = true; },
      play: async () => {
        player.playCalls += 1;
        if (overrides.onPlay) return overrides.onPlay(player);
      },
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
      emitEnded() { listeners.get('ended')?.(); },
      emitError() { listeners.get('error')?.(); },
    };
    players.push(player);
    return player;
  };

  const defaultFetch = async (url, init) => {
    const entry = { url, init, body: init?.body ? JSON.parse(init.body) : null, aborted: false };
    init?.signal?.addEventListener?.('abort', () => { entry.aborted = true; });
    calls.push(entry);
    if (overrides.onFetch) return overrides.onFetch(entry);
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'x-speech-provider' ? 'azure' : 'audio/mpeg') },
      blob: async () => new Blob(['mock-mp3'], { type: 'audio/mpeg' }),
    };
  };

  const controller = HubPwaTts.create({
    getContext: () => context,
    onState: (s) => states.push(s),
    createAudio,
    createObjectURL: () => {
      const u = `blob:pwa-tts-${++urlSeq}`;
      createdUrls.push(u);
      return u;
    },
    revokeObjectURL: (u) => revokedUrls.push(u),
    fetchImpl: overrides.fetchImpl || defaultFetch,
  });

  return { HubPwaTts, controller, context, calls, createdUrls, revokedUrls, states, players };
}

const flush = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('static CSP guardrails, CSS tokens, and visible button contrast styles hold for pure Azure TTS modules (#1609 #1620)', () => {
  for (const file of ['./pwa-tts.js', './pwa-tts-ui.js']) {
    const src = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|style=|getUserMedia|MediaRecorder|speechSynthesis/i.test(src), false, `${file} must have zero HTML sinks, inline styles, ASR, or browser speechSynthesis`);
  }
  const ttsCss = fs.readFileSync(new URL('./pwa-tts.css', import.meta.url), 'utf8');
  const stylesCss = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const usedTokens = new Set([...ttsCss.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map((m) => m[1]));
  assert.ok(usedTokens.size > 0);
  for (const token of usedTokens) {
    assert.ok(stylesCss.includes(`${token}:`), `CSS token ${token} must be defined in web/styles.css`);
  }
  // Stop & play buttons must never regress to borderless same-surface text
  assert.match(ttsCss, /\.pwa-tts-stop\s*\{[^}]*--danger[^}]*\}/s, 'stop button must use danger semantic styling');
  assert.match(ttsCss, /\.pwa-tts-play\s*\{[^}]*--accent[^}]*\}/s, 'play button must use accent semantic styling');
  assert.doesNotMatch(ttsCss, /\.pwa-tts-button\s*\{[^}]*border:\s*0\b[^}]*\}/s, 'speech buttons must keep visible borders');
});

test('extractSpeechText preserves short inline English/UI terms while stripping fenced code, code expressions, paths, hashes, images, and URLs (#1609 #1620)', () => {
  for (const withMarkdownRender of [true, false]) {
    const HubPwaTts = loadPwaTtsModule({ withMarkdownRender });
    const fakeWinPath = ['D:', 'example', 'repo', 'app.js'].join('\\');
    const markdown = [
      '第一段 **加粗** 和 [查看 `showApp()` 文档](HTTPS://EXAMPLE.TEST/secret?token=1) 及 [维基](https://en.wikipedia.org/wiki/Foo_(bar))。',
      '`StackChan` / `Camera` 两个固定分组显示 `0`，而按实际设备动态生成的 `Mobile Robot`（小车）分组直接不显示。',
      '点 `Devices` 右侧的 `+`，在 `showApp()` 时立即 `DeviceControlUi.refresh()`，类型是 `mobile_robot`。',
      '请看https://example.com/doc。然后重启服务并验证结果。',
      '当 x < 10 且 y > 5 时，返回 true。',
      '第一条：latency < 200ms。',
      '第二条：请确认 timeout > 1000ms。',
      `双反引号调用 \`\`privateCode(\`nested\`)\`\`、表达式 \`const x = a && b;\`、带参调用 \`secretFn(arg1, arg2)\`、路径 \`${fakeWinPath}\`、POSIX \`/home/example/app/index.mjs\`、哈希 \`a86550f2db66f109f37916cf0249629125ac3154\` 和工单 \`wo_1798836884204_7d517d12\` 都不朗读。`,
      '图片 ![架构图](https://img.example.test/a.png) 和裸链接 HTTPS://API.EXAMPLE.TEST/v1?x=1 以及 www.example.org/foo。',
      '> ~~~sh',
      '> echo quotedSecretToken',
      '> ~~~',
      '> 引用内正文保留。',
      '````md',
      '外层四反引号开始',
      '```js',
      'nestedPrivateCode()',
      '```',
      '````',
      '中间正文保留。',
      '~~~bash',
      'echo tildeSecret',
      '~~~',
      '尾段正文保留。',
      '> ```python',
      '> unterminatedSecret()',
      '> print("must not leak to EOF")',
    ].join('\n');

    const prose = HubPwaTts.extractSpeechText(markdown);
    assert.match(prose, /第一段 加粗 和 查看 showApp 文档 及 维基/);
    assert.match(prose, /StackChan \/ Camera 两个固定分组显示 0，而按实际设备动态生成的 Mobile Robot（小车）分组直接不显示/);
    assert.match(prose, /点 Devices 右侧的 \+，在 showApp 时立即 DeviceControlUi\.refresh，类型是 mobile robot/);
    assert.match(prose, /请看。然后重启服务并验证结果/);
    assert.match(prose, /当 x < 10 且 y > 5 时，返回 true/);
    assert.match(prose, /第一条：latency < 200ms。第二条：请确认 timeout > 1000ms/);
    assert.match(prose, /引用内正文保留/);
    assert.match(prose, /中间正文保留/);
    assert.match(prose, /尾段正文保留/);
    assert.doesNotMatch(prose, /privateCode|secretFn|const x|example\/app|repo\\app|a86550f2|1798836884204|nestedPrivateCode|tildeSecret|quotedSecretToken|unterminatedSecret|must not leak|HTTPS?:\/\/|example\.test|example\.org|example\.com|wikipedia\.org/i);

    assert.equal(HubPwaTts.extractSpeechText('```js\nonlyCode()\n```'), '');
  }
});

test('splitSpeechChunks uses a short first chunk for fast start, caps chunks <= 1000 without splitting surrogate pairs, and rejects > 12000 chars (#1609)', () => {
  const HubPwaTts = loadPwaTtsModule();
  const s1 = '这是第一句简短摘要，用来保证首音尽量在大约一秒内开始播放。';
  const s2 = '这是第二段详细分析。'.repeat(120);
  const chunks = HubPwaTts.splitSpeechChunks(`${s1}${s2}`);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0].length <= 220, `first chunk should be short for low latency, got ${chunks[0].length}`);
  assert.ok(chunks.every((c) => c.length > 0 && c.length <= 1000));

  // Emoji surrogate pair boundary safety
  const emojiText = '😀'.repeat(700);
  const emojiChunks = HubPwaTts.splitSpeechChunks(emojiText);
  assert.ok(emojiChunks.length >= 2);
  for (const chunk of emojiChunks) {
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(chunk), false, 'must never split UTF-16 surrogate pairs');
  }
});

test('speak uses pure Azure TTS (provider=azure, fallback=false), prefetches next chunk while playing, and revokes all Blob URLs (#1609)', async () => {
  let resolveSecondFetch;
  let fetchIndex = 0;
  const f = createFixture({
    onFetch: async () => {
      fetchIndex += 1;
      if (fetchIndex === 2) {
        await new Promise((resolve) => { resolveSecondFetch = resolve; });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'x-speech-provider' ? 'azure' : 'audio/mpeg') },
        blob: async () => new Blob([`mp3-${fetchIndex}`], { type: 'audio/mpeg' }),
      };
    },
  });

  const longProse = `${'第一句先快速播报。'.repeat(10)}${'后续补充说明内容。'.repeat(40)}`;
  const speakPromise = f.controller.speak({ messageId: 'm-1', content: longProse });
  await flush(10);

  // First chunk playing; second chunk already prefetched in background!
  assert.equal(f.controller.getState().phase, 'playing');
  assert.equal(f.calls.length, 2, 'second chunk should start prefetching while first chunk plays');
  for (const call of f.calls) {
    assert.equal(call.url, '/api/speech/tts');
    assert.equal(call.init.credentials, 'same-origin');
    assert.equal(call.init.cache, 'no-store');
    assert.equal(call.body.provider, 'azure');
    assert.equal(call.body.fallback, false);
    assert.equal(call.body.featureTag, 'pwa_tts');
  }

  resolveSecondFetch();
  await flush(5);
  f.players[0].emitEnded();
  await flush(10);
  // Single HTMLAudioElement reused across chunks so mobile WebKit keeps gesture unlock
  assert.equal(f.players.length, 1, 'must reuse a single HTMLAudioElement across multi-chunk playback');
  assert.equal(f.players[0].playCalls, 2);
  assert.equal(f.controller.getState().phase, 'playing');

  f.players[0].emitEnded();
  assert.equal(await speakPromise, true);
  assert.equal(f.controller.getState().phase, 'idle');
  assert.deepEqual(f.revokedUrls.sort(), f.createdUrls.sort(), 'every created Blob URL must be revoked');
});

test('speak rejects code-only replies, >12000 prose chars, invalid audio blobs, and surfaces Azure HTTP errors explicitly (#1609)', async () => {
  const f = createFixture();
  assert.equal(await f.controller.speak({ messageId: 'code-only', content: '```ts\nconst x = 1;\n```' }), false);
  assert.equal(f.calls.length, 0);
  assert.match(f.controller.getState().error, /没有可朗读的正文/);

  assert.equal(await f.controller.speak({ messageId: 'too-long', content: '字'.repeat(12001) }), false);
  assert.equal(f.calls.length, 0);
  assert.match(f.controller.getState().error, /12000/);

  const errFixture = createFixture({
    onFetch: async () => ({
      ok: false,
      status: 503,
      headers: { get: () => 'application/json' },
      json: async () => ({ ok: false, error: 'Azure Speech 尚未配置', hint: '请前往云能力密钥配置' }),
    }),
  });
  assert.equal(await errFixture.controller.speak({ messageId: 'm-err', content: '你好世界。' }), false);
  assert.equal(errFixture.controller.getState().phase, 'idle');
  assert.match(errFixture.controller.getState().error, /Azure Speech 尚未配置/);

  const badBlobFixture = createFixture({
    onFetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/plain' },
      blob: async () => new Blob(['not audio'], { type: 'text/plain' }),
    }),
  });
  assert.equal(await badBlobFixture.controller.speak({ messageId: 'm-bad', content: '你好世界。' }), false);
  assert.match(badBlobFixture.controller.getState().error, /无效音频/);
});

test('NotAllowedError enters blocked state until explicit resume(), and cancel aborts prefetches and revokes URLs (#1609)', async () => {
  let attempt = 0;
  const f = createFixture({
    onPlay: async () => {
      attempt += 1;
      if (attempt === 1) {
        const err = new Error('Playback blocked');
        err.name = 'NotAllowedError';
        throw err;
      }
    },
  });

  const p = f.controller.speak({ messageId: 'm-block', content: '需要点击播放的一句话。' });
  await flush(10);
  assert.equal(f.controller.getState().phase, 'blocked');
  assert.equal(f.revokedUrls.length, 0, 'blocked audio URL must remain valid for resume()');

  assert.equal(await f.controller.resume(), true);
  assert.equal(f.controller.getState().phase, 'playing');
  f.controller.cancel();
  assert.equal(await p, false);
  assert.equal(f.controller.getState().phase, 'idle');
  assert.deepEqual(f.revokedUrls, f.createdUrls);
});

test('auto-read is opt-in, preserves seen IDs across pagination/return-to-latest and syncingSessionState, and resets on session change (#1609)', async () => {
  const f = createFixture();
  const m1 = { messageId: 'm-1', content: '历史回复一。' };
  const m2 = { messageId: 'm-2', content: '历史回复二。' };
  f.controller.observe([m1, m2], { ready: true });
  assert.equal(f.calls.length, 0);

  // Opt in: must NOT read already-present m1/m2 (even after a prior manual error on code-only message)
  assert.equal(await f.controller.speak({ messageId: 'code-only', content: '```js\n1\n```' }), false);
  f.controller.setAutoRead(true, [m1, m2]);
  await flush(10);
  assert.equal(f.calls.length, 0);
  assert.equal(f.controller.getState().error, '');

  // Paginate to older messages (viewingOlder => ready: false), evicting m1/m2 from current window
  const old1 = { messageId: 'old-1', content: '更早历史一。' };
  const old2 = { messageId: 'old-2', content: '更早历史二。' };
  f.controller.observe([old1, old2], { ready: false });
  await flush(10);
  assert.equal(f.calls.length, 0);

  // Return to latest (ready: true) showing m1/m2 again: MUST NOT reread m1 or m2!
  f.controller.observe([m1, m2], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 0, 'returning to latest after pagination must never reread already-seen replies');

  // Syncing arrival (syncingSessionState => ready: false): baseline mSync without speaking
  const mSync = { messageId: 'm-sync', content: '同步拉回的历史回复。' };
  f.controller.observe([m1, m2, mSync], { ready: false });
  await flush(10);
  assert.equal(f.calls.length, 0);
  f.controller.observe([m1, m2, mSync], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 0, 'replies observed while syncing must remain marked seen after ready');

  // Truly new reply arrives after ready: MUST auto-read once
  const mNew = { messageId: 'm-new', content: '这是刚刚到达的新回复。' };
  f.controller.observe([m1, m2, mSync, mNew], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 1);
  assert.equal(f.controller.getState().messageId, 'm-new');
  f.controller.observe([m1, m2, mSync, mNew], { ready: true });
  f.players[0].emitEnded();
  await flush(10);
  assert.equal(f.calls.length, 1, 'duplicate observe must never speak twice');

  // Switching session resets autoRead to false and cancels playback
  f.context.sessionId = 'sess-2';
  f.controller.sync();
  assert.equal(f.controller.getState().autoRead, false);
  f.controller.observe([{ messageId: 's2-1', content: '新会话回复。' }], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 1);

  // Opting into autoRead while loadingSession (ready: false) must baseline arriving history without speaking it
  f.controller.setAutoRead(true, [], { ready: false });
  f.controller.observe([{ messageId: 's2-h1', content: '加载完成后的历史一。' }, { messageId: 's2-h2', content: '加载完成后的历史二。' }], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 1, 'history arriving when loadingSession completes must not be auto-read');

  // Same-session markSyncing() -> history replay rendered after syncing clears must also baseline without speaking
  f.controller.markSyncing();
  f.controller.observe([{ messageId: 's2-h1', content: '加载完成后的历史一。' }, { messageId: 's2-h2', content: '加载完成后的历史二。' }, { messageId: 's2-replayed', content: '重连回放的历史。' }], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 1, 'session.history replay after markSyncing() must not be auto-read');

  // Sign-out reset() clears autoRead even if same member/session later logs back in via SPA
  assert.equal(f.controller.getState().autoRead, true);
  f.controller.reset();
  assert.equal(f.controller.getState().autoRead, false);
  f.controller.sync();
  assert.equal(f.controller.getState().autoRead, false);
  f.controller.observe([{ messageId: 's2-after-login', content: '重新登录后的消息。' }], { ready: true });
  await flush(10);
  assert.equal(f.calls.length, 1);
});

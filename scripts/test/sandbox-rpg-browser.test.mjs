import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

test('real browser: sandbox lobby/stage, drafts, controls and private audio at 360/390/1280px in three themes', { timeout: 90000 }, async () => {
  const require = createRequire(import.meta.url);
  const { SANDBOX_TEMPLATES, createSandboxGame, applyDirectorAction, submitAction, projectGameView } =
    require('../../api/src/lib/gameSandboxRpg.js');
  const agents = [
    { hostId: 'dsh', adapterType: 'dsh', displayName: '本地 DSH 节点', online: true, models: ['model-a'] },
    { hostId: 'copilot', adapterType: 'copilot-cli', displayName: '本地 Copilot 节点', online: true, models: ['model-b'] },
  ];
  let gameNumber = 0;
  const prepareGame = (body = {}) => {
    const game = createSandboxGame({ ...body, availableAgents: agents, memberId: 'qa-owner', gameId: `browser_${++gameNumber}` });
    const seatId = game.seats[0].seatId;
    assert.equal(applyDirectorAction(game, { type: 'event', text: `${game.seats[0].name}发现了一片会写字的树叶。` }).ok, true);
    assert.equal(applyDirectorAction(game, { type: 'whisper', seatId, text: '请留意树叶上的秘密符号。' }).ok, true);
    assert.equal(submitAction(game, seatId, { text: '我们一起找找线索吧，也许答案就在身边。', action: '蹲下来仔细观察叶片。' }).ok, true);
    return projectGameView(game, { viewerMemberId: 'qa-owner' });
  };
  const fixture = { agents, templates: SANDBOX_TEMPLATES, game: prepareGame() };
  const root = path.resolve(import.meta.dirname, '..', '..');
  const browserPath = [
    process.env.BROWSER_PATH,
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find((candidate) => candidate && fs.existsSync(candidate));
  assert.ok(browserPath, 'Requires Chromium/Edge or BROWSER_PATH, as does npm run test:web.');
  const profile = path.join(root, 'scripts', 'test', `.sandbox-rpg-browser-${process.pid}`);
  const artifacts = process.env.SANDBOX_RPG_QA_DIR && path.resolve(root, process.env.SANDBOX_RPG_QA_DIR);
  if (artifacts) {
    fs.mkdirSync(artifacts, { recursive: true });
  }
  const indexHtml = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
  const styleAssets = [...indexHtml.matchAll(/<link\b[^>]*rel=["'](?:stylesheet|x-lazy-stylesheet)["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
    .map((m) => m[1]);
  const assets = ['dom-helpers.js', 'game-audio-controls.js', 'werewolf-stage.js', 'werewolf-audio.js', 'sandbox-rpg.js'];
  const html = `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    ${styleAssets.map((name) => `<link rel="stylesheet" href="/${name}">`).join('')}${assets.map((name) => `<script src="/${name}" defer></script>`).join('')}
    </head><body><main id="mount" class="game-shell"></main></body></html>`;
  const server = http.createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/api/games') {
      let body = '';
      request.on('data', (data) => { body += data; });
      request.on('end', () => {
        try {
          response.setHeader('Content-Type', 'application/json; charset=utf-8');
          response.end(JSON.stringify({ game: prepareGame(JSON.parse(body)) }));
        } catch (error) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: error.message }));
        }
      });
      return;
    }
    const name = request.url.split('?')[0].slice(1);
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'");
    if (styleAssets.includes(name) || assets.includes(name)) {
      response.setHeader('Content-Type', `${name.endsWith('.css') ? 'text/css' : 'text/javascript'}; charset=utf-8`);
      response.end(fs.readFileSync(path.join(root, 'web', name)));
    } else {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(html);
    }
  });
  let browser;
  let socket;
  let send;
  try {
    fs.mkdirSync(profile);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = spawn(browserPath, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    let launchError;
    browser.on('error', (error) => { launchError = error; });
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile); i++) {
      if (launchError) throw launchError;
      assert.ok(i < 100 && browser.exitCode === null, 'Browser readiness timed out.');
      await delay(100);
    }
    const endpoint = `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8').split('\n')[0].trim()}`;
    const [targets, protocol] = await Promise.all([
      fetch(`${endpoint}/json/list`).then((r) => r.json()),
      fetch(`${endpoint}/json/protocol`).then((r) => r.json()),
    ]);
    socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    });
    send = (method, params = {}) => {
      const [domain, name] = method.split('.');
      const command = protocol.domains.find((d) => d.domain === domain)?.commands.find((c) => c.name === name);
      assert.ok(command, `Verify ${method} against the running browser schema.`);
      for (const key of Object.keys(params)) assert.ok(command.parameters?.some((p) => p.name === key), `${method}.${key}`);
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, 10000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    };
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression: typeof expression === 'function' ? `(${expression})()` : expression,
        returnByValue: true, awaitPromise: true });
      assert.ok(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    await send('Page.enable');
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    for (let i = 0; !await evaluate('document.readyState === "complete" && Boolean(window.SandboxRpg)'); i++) {
      assert.ok(i < 100, 'Sandbox assets did not become ready.');
      await delay(50);
    }
    await evaluate(`window.engineFixture = ${JSON.stringify(fixture)};`);
    await evaluate(() => {
      window.calls = [];
      window.gr = { active: true, view: 'match', experienceMode: 'text', speedMs: 1800, autoPlay: false,
        agents: engineFixture.agents, games: [], sandboxTemplates: engineFixture.templates };
      window.game = engineFixture.game;
      window.mode = 'lobby';
      window.ctx = { gr, models: (a) => a.models, adapterLabel: (a) => a.hostId,
        render: () => window.draw(), create: () => {
          window.creationPromise = fetch('/api/games', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(SandboxRpg.creationBody(gr)) }).then(async (response) => {
            const data = await response.json();
            if (!response.ok) throw new Error(data.error);
            game = data.game; mode = 'match'; gr.stepping = false; gr.ttsPlaying = false; draw();
          });
        }, refresh() {}, open() {}, remove() {}, lobby() {},
        action: async (body) => { calls.push(body); return true; }, step: () => calls.push('step'),
        replay: (_, e) => calls.push({ replay: e.id }), pause: () => { gr.autoPlay = false; },
        stopVoice: () => calls.push('stop'), unlockVoice() {}, schedule() {},
        setMode: (m) => { gr.experienceMode = m; draw(); } };
      window.draw = () => {
        const saved = SandboxRpg.captureFocus();
        WerewolfStage.cleanup(gr);
        const shell = document.createElement('main'); shell.className = 'game-shell';
        document.getElementById('mount').replaceChildren(shell);
        if (mode === 'lobby') { SandboxRpg.renderSwitcher(shell, ctx); SandboxRpg.renderLobby(shell, ctx); }
        else { gr.activeGame = game; SandboxRpg.renderMatch(shell, game, ctx); }
        SandboxRpg.restoreFocus(shell, saved);
      };
      window.check = (condition, message) => { if (!condition) throw new Error(message); };
      window.byLabel = (label) => [...document.querySelectorAll('[aria-label]')].find((el) => el.getAttribute('aria-label') === label);
      window.click = (name) => {
        const el = [...document.querySelectorAll('button')].find((button) => button.textContent === name);
        check(el && !el.disabled, `Button unavailable: ${name}`); el.click();
      };
      window.fill = (label, value, event = 'input') => {
        const el = byLabel(label); check(el, `Missing ${label}`);
        el.value = value; el.dispatchEvent(new Event(event, { bubbles: true }));
      };
      window.layout = () => {
        const shell = document.querySelector('.rpg-shell');
        const bad = [...shell.querySelectorAll('button,input:not([type="checkbox"]),textarea,select,summary,.rpg-check')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width && r.height && (r.right > innerWidth + 1 || r.left < -1 || r.height < 43);
        }).map((el) => el.getAttribute('aria-label') || el.textContent);
        check(document.documentElement.scrollWidth <= innerWidth + 1 && !bad.length, `Overflow/touch target: ${JSON.stringify(bad)}`);
      };
    });
    const matrix = [];
    for (const width of [360, 390, 1280]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
      for (const theme of ['business', 'tech', 'playful']) {
        const capture = async (state, anchor = '') => {
          if (!artifacts) return;
          await evaluate(anchor ? `byLabel(${JSON.stringify(anchor)}).scrollIntoView({block:'start'});` : 'window.scrollTo(0,0)');
          const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
          fs.writeFileSync(path.join(artifacts, `${width}-${theme}-${state}.png`), Buffer.from(shot.data, 'base64'));
        };
        await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; mode = 'lobby'; draw(); layout();`);
        await capture('lobby');
        await evaluate(async () => {
          for (const template of gr.sandboxTemplates) {
            click(template.title);
            const body = SandboxRpg.creationBody(gr);
            for (const key of ['title', 'worldSetting', 'toneRules', 'sceneState']) check(body[key] === template[key], `Template field mismatch: ${key}`);
            check(body.customSeats[0].name === template.customSeats[0].name, 'Template character mismatch');
          }
          click(gr.sandboxTemplates.find((t) => t.id === 'forest_academy').title);
          fill('角色 1 · 秘密目标', '悄悄保护许愿树的新芽');
          fill('角色 1 · 在线节点', 'copilot', 'change');
          check(byLabel('角色 1 · 秘密目标').value === '悄悄保护许愿树的新芽', 'Lost secret draft');
          check(SandboxRpg.creationBody(gr).customSeats[0].model === 'model-b', 'Wrong model');
          click('开启沙盒'); await creationPromise; layout();
          check(game.seats[0].secretGoal === '悄悄保护许愿树的新芽', 'Engine rejected edited secret');
          const whisper = game.directorTimeline.find((e) => e.kind === 'whisper');
          check(!byLabel(`重播公开记录 ${whisper.id}`) && byLabel(`重播公开记录 ${game.channels.public[0].id}`), 'Private replay exposed');
          check(byLabel('导演时间线').textContent.includes('蹲下来仔细观察叶片。'), 'Missing engine-generated stage action');
        });
        await capture('idle');
        await evaluate(() => {
          fill('公开事件', '小栎，请听听许愿树的声音。'); fill('悄悄话内容', '留意书页背后的星星符号。');
          gr.stepping = true; gr.autoPlay = true; game.paused = false; draw(); layout();
          check(byLabel('公开事件').value === '小栎，请听听许愿树的声音。', 'Lost event draft');
          byLabel('公开事件').focus(); draw();
          check(document.activeElement.getAttribute('aria-label') === '公开事件', 'Lost focus');
        });
        await capture('thinking');
        await capture('director', '公开事件表单');
        await capture('timeline', '导演时间线');
        await evaluate(async () => {
          click('注入公开事件'); click('发送悄悄话'); await Promise.resolve();
          check(calls.some((e) => e.type === 'event' && e.text === '小栎，请听听许愿树的声音。'), 'Event not sent');
          check(calls.some((e) => e.type === 'whisper' && e.text === '留意书页背后的星星符号。'), 'Whisper not sent');
          click('暂停推进');
          check(calls.some((e) => e.type === 'set_paused' && e.paused), 'Pause not sent');
          const speech = game.speeches.at(-1);
          gr.stepping = false; gr.ttsPlaying = true; gr.ttsSpeakingSeatId = speech.seatId;
          gr.ttsSpeakingText = speech.text; gr.ttsSpeakingKey = `sandbox:${game.gameId}:${speech.id}`; draw(); layout();
        });
        await capture('speaking');
        await evaluate(() => {
          click('⏹ 停止播报'); check(calls.includes('stop'), 'Shared stop failed');
          WerewolfStage.cleanup(gr, { reset: true }); gr.ttsPlaying = false;
        });
        const evidence = { width, theme, states: ['lobby', 'idle', 'thinking', 'speaking'] };
        matrix.push(evidence);
        console.log(`[sandbox-rpg-browser] ${width}px ${theme}: ${evidence.states.join('/')} layouts and controls passed.`);
      }
    }
    assert.equal(matrix.length, 9);
    if (artifacts) fs.writeFileSync(path.join(artifacts, 'matrix.json'), `${JSON.stringify(matrix, null, 2)}\n`);
  } finally {
    if (send) { try { await send('Browser.close'); } catch {} }
    socket?.close();
    if (browser && browser.exitCode === null) {
      await Promise.race([once(browser, 'exit'), delay(5000)]);
      if (browser.exitCode === null) browser.kill();
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

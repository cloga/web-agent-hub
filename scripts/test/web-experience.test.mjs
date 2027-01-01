import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const app = fs.readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');
const hostUpdateUi = fs.readFileSync(new URL('../../web/host-update-ui.js', import.meta.url), 'utf8');
const sidebarReorder = fs.readFileSync(new URL('../../web/sidebar-reorder.js', import.meta.url), 'utf8');
const timeline = fs.readFileSync(new URL('../../web/live-stream-timeline.js', import.meta.url), 'utf8');
const executionTrace = fs.readFileSync(new URL('../../web/execution-trace.js', import.meta.url), 'utf8');

test('the classic entry loads execution trace helpers after their dependencies and before app', () => {
  const html = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script src="\/([^"]+)" defer><\/script>/g)].map(([, asset]) => asset);
  const trace = scripts.indexOf('execution-trace.js');
  assert.notEqual(trace, -1, 'execution-trace.js must be a deferred classic script with a clean source URL');
  for (const dependency of ['tool-telemetry.js', 'live-stream-timeline.js']) {
    const index = scripts.indexOf(dependency);
    assert.ok(index >= 0 && index < trace, `${dependency} must load before execution-trace.js`);
  }
  assert.ok(scripts.indexOf('app.js') > trace, 'app.js must load after execution-trace.js');
});

test('the Project Lead composer consumes a grant once and never into another session', () => {
  const projects = fs.readFileSync(new URL('../../web/projects.js', import.meta.url), 'utf8');
  const chip = { hidden: true };
  const checkbox = { checked: false };
  const text = {};
  const context = vm.createContext({ chip, checkbox, text, label: () => 'This turn only' });
  const start = projects.indexOf('  function createLocalEditOverride(');
  assert.ok(start >= 0);
  vm.runInContext(projects.slice(start, projects.indexOf('\n  function ', start + 3)), context);
  const control = context.createLocalEditOverride(chip, checkbox, text);
  const lead = { sessionId: 'lead', memberId: 'owner', sessionRole: 'project_coordinator' };
  const project = { ownerMemberId: 'owner' };
  control.render(lead, project);
  assert.equal(chip.hidden, false);
  assert.equal(checkbox.checked, false);
  checkbox.checked = true;
  control.render(lead, project);
  assert.equal(control.take('other-session'), false);
  assert.equal(control.take('lead'), true);
  assert.equal(checkbox.checked, false);
  assert.equal(control.take('lead'), false);

  checkbox.checked = true;
  control.render(lead, { ...project, leadLocalEditPolicy: 'allow_local_edit' });
  assert.equal(chip.hidden, true);
  assert.equal(control.take('lead'), false);
  for (const session of [{ ...lead, isSuperMaster: true }, { ...lead, scopeKind: 'fleet_ops' },
    { ...lead, memberId: 'guest' }]) {
    control.render(session, project);
    assert.equal(chip.hidden, true);
  }
});

test('sidebar section order restores Favorites and places Machines and Devices last', () => {
  const expected = ['super-master', 'projects', 'favorites', 'rooms', 'game-room', 'machines', 'devices'];
  const context = vm.createContext({ window: {} });
  vm.runInContext(sidebarReorder, context);
  const ctrl = context.window.HubSidebarReorder.create({ els: {} });
  assert.deepEqual(Array.from(ctrl.SIDEBAR_SECTION_ORDER), expected);
  const sections = Object.fromEntries([...expected].reverse().map((key) => [key, { key }]));

  const renderStart = app.indexOf('  function renderSessions(');
  const renderEnd = app.indexOf('\n  function ', renderStart + 1);
  const renderer = app.slice(renderStart, renderEnd > renderStart ? renderEnd : app.length);
  const mount = renderer.match(/const canReorderSections = mountSidebarSections\(\{[\s\S]+?\}, sectionOrderFocus\);/);
  assert.ok(mount, 'renderSessions must mount through mountSidebarSections');
  const nodes = { smSec: sections[expected[0]], projectSection: sections[expected[1]],
    roomSec: sections[expected[3]], gameNavSec: sections[expected[4]], machinesSec: sections[expected[5]],
    isMachineViewActive: false, activeSession: null, hasActiveFavorite: false,
    hubFavorites: { renderSection: () => sections[expected[2]] },
    window: { DeviceControlUi: { renderSection: () => sections[expected[6]] } },
    createSidebarSection: () => ({}), createSidebarAddButton: () => ({}), renderSessions: () => {} };
  for (const section of Object.values(sections)) section.dataset = {};
  for (const [embedMode, saved, target] of [[false, [], expected], [false, ['devices'], ['devices', ...expected.slice(0, -1)]],
    [true, ['devices'], expected]]) {
    const mounted = [];
    const { mountSidebarSections } = context.window.HubSidebarReorder.create({ embedMode, state: { member: {} },
      loadStringOrder: () => saved, els: { sessionList: { addEventListener() {}, append: (node) => mounted.push(node.key) } } });
    vm.runInNewContext(mount[0], { ...nodes, mountSidebarSections, sectionOrderFocus: {} });
    assert.deepEqual(mounted, target);
  }
  assert.deepEqual(Array.from(renderer.matchAll(/els\.sessionList\.appendChild\((\w+)\)/g), ([, node]) => node),
    ['favoritesSection', 'empty', 'offlineSection']);
});

test('sidebar section order ignores stale keys, appends missing entries, and skips unavailable sections', () => {
  const context = vm.createContext({ window: {} });
  vm.runInContext(sidebarReorder, context);
  const saved = ['devices', 'obsolete', 'projects', 'devices', 'favorites'];
  const mounted = [];
  const ctrl = context.window.HubSidebarReorder.create({ state: { member: {} },
    loadStringOrder: () => saved, els: { sessionList: { addEventListener() {}, append: (node) => mounted.push(node.dataset.sidebarSection) } } });
  const sections = Object.fromEntries(['devices', 'projects', 'machines'].map((key) => [key, { dataset: {} }]));
  ctrl.mountSidebarSections(sections, {});
  assert.deepEqual(mounted, ['devices', 'projects', 'machines']);
});

test('offline machine groups always sink below online machines while preserving custom order within each partition', () => {
  const context = vm.createContext({ window: {} });
  vm.runInContext(sidebarReorder, context);
  const ctrl = context.window.HubSidebarReorder.create({ els: {} });
  const savedOrder = ['laptop', 'desktop', 'old-box', 'dell', 'lochen'];
  const groups = [
    { key: 'lochen', hosts: [{ hostId: 'h1', online: true }] },
    { key: 'laptop', hosts: [{ hostId: 'h2', online: false }, { hostId: 'h3', online: false }] },
    { key: 'dell', hosts: [{ hostId: 'h4', online: true }, { hostId: 'h5', online: false }] },
    { key: 'old-box', hosts: [{ hostId: 'h6', online: false }] },
    { key: 'desktop', hosts: [{ hostId: 'h7', online: true }] },
    { key: 'new-online', hosts: [{ hostId: 'h8', online: true }] },
    { key: 'new-offline', hosts: [{ hostId: 'h9', online: false }] },
  ];
  const ordered = ctrl.sortMachineGroups(groups, savedOrder).map((g) => g.key);
  assert.deepEqual(ordered, ['desktop', 'dell', 'lochen', 'new-online', 'laptop', 'old-box', 'new-offline']);

  // When laptop comes back online, it returns to its saved position among online machines.
  groups[1].hosts[0].online = true;
  const recovered = ctrl.sortMachineGroups(groups, savedOrder).map((g) => g.key);
  assert.deepEqual(recovered, ['laptop', 'desktop', 'dell', 'lochen', 'new-online', 'old-box', 'new-offline']);
});

test('ordinary sidebar session reads ignore stale responses, hydrate favorites, and respond to account changes', async () => {
  const favoritesSrc = fs.readFileSync(new URL('../../web/favorites.js', import.meta.url), 'utf8');
  const state = { member: { memberId: 'owner' } };
  const pending = [];
  const win = {};
  const storage = new Map();
  const context = vm.createContext({ window: win, localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); } }, navigator: { onLine: true } });
  vm.runInContext(favoritesSrc, context, { filename: 'web/favorites.js' });
  const ctrl = win.HubFavorites.createFavoritesController({
    state, els: {}, embedMode: false, nav: (k) => k, renderSessions: () => {},
    api: (route) => {
      assert.equal(route, '/api/sessions');
      return new Promise((resolve) => pending.push(resolve));
    },
  });
  const older = ctrl.fetchSidebarSessions();
  const newer = ctrl.fetchSidebarSessions();
  const response = { memberId: 'owner', sessions: [{ sessionId: 'latest' }], favorites: { memberId: 'owner', revision: 2, items: [] } };
  pending[1](response);
  assert.equal(await newer, response);
  assert.equal(ctrl.currentFavorites().snapshot.revision, 2);
  pending[0]({ memberId: 'owner', sessions: [], favorites: { memberId: 'owner', revision: 1, items: [] } });
  assert.equal(await older, null);
  const beforeSwitch = ctrl.fetchSidebarSessions();
  state.member = { memberId: 'member' };
  pending[2](response);
  await assert.rejects(beforeSwitch, /账号已切换/);
});

test('openFavorite switches immediately without POST /api/sessions for known sessions and shows optimistic loading for unbound native favorites', async () => {
  const favoritesSrc = fs.readFileSync(new URL('../../web/favorites.js', import.meta.url), 'utf8');
  const prevMsgs = [{ messageId: 'm1', role: 'user', content: 'keep me' }];
  const state = {
    member: { memberId: 'owner' },
    activeSessionId: 'prev',
    messages: prevMsgs.slice(),
    sessions: [{ sessionId: 's_known', hostId: 'h1', title: 'stackChan' }],
  };
  const els = { chatTitle: { textContent: 'Previous Chat' } };
  const apiCalls = [];
  const selected = [];
  const timeline = [];
  const pendingPosts = [];
  let loadingActive = false;
  const win = {};
  const storage = new Map();
  const context = vm.createContext({ window: win, localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); } }, navigator: { onLine: true } });
  vm.runInContext(favoritesSrc, context, { filename: 'web/favorites.js' });
  const ctrl = win.HubFavorites.createFavoritesController({
    state,
    els,
    embedMode: false,
    nav: (k) => k,
    renderSessions: () => {},
    refreshSessionsStatus: async () => {},
    toggleSidebar: (open) => { if (open === false) timeline.push('closeSidebar'); },
    setSessionLoading: (val) => { loadingActive = val; timeline.push(`loading:${val}`); },
    renderMessages: () => { timeline.push(`render:${state.messages.length}`); },
    selectSession: async (sessionId, opts) => {
      timeline.push(`select:${sessionId}`);
      ctrl.onSelectSession(opts?.favoriteSource || '');
      state.activeSessionId = sessionId;
      els.chatTitle.textContent = sessionId;
      selected.push({ sessionId, opts });
    },
    api: (route, opts) => {
      apiCalls.push({ route, opts });
      return new Promise((resolve, reject) => { pendingPosts.push({ resolve, reject }); });
    },
  });

  const knownItem = { key: '["s_known"]', sessionId: 's_known', hostId: 'h1', title: 'stackChan', online: true };
  const nativeItem = { key: '["h2","dsh_9"]', sessionId: '', dshSessionId: 'dsh_9', hostId: 'h2', title: 'Twins agent', online: true };
  ctrl.currentFavorites().snapshot = { memberId: 'owner', revision: 1, items: [knownItem, nativeItem] };

  // 1) Known local session: closes sidebar and selects immediately with zero POST /api/sessions round-trips
  await ctrl.openFavorite(knownItem);
  assert.equal(apiCalls.length, 0);
  assert.deepEqual(timeline, ['closeSidebar', 'select:s_known']);
  assert.equal(selected[0].sessionId, 's_known');
  assert.equal(selected[0].opts.expandTree, false);
  assert.equal(selected[0].opts.favoriteSource, '["s_known"]');
  ctrl.onSelectSession('["s_known"]', 's_known');
  assert.equal(ctrl.restoreFavoriteSourceForSession('s_known'), '["s_known"]', 'reopening a session last selected from Favorites must restore its favorite origin (#1468)');
  assert.equal(ctrl.restoreFavoriteSourceForSession('s_other'), '', 'unrelated session must not inherit favorite origin');
  ctrl.onSelectSession('', 's_known');
  assert.equal(ctrl.restoreFavoriteSourceForSession('s_known'), '', 'selecting from Compute clears persisted favorite origin');

  // 2) Unbound native favorite: closes sidebar and enters optimistic loading BEFORE POST /api/sessions resolves
  state.activeSessionId = 'prev';
  state.messages = prevMsgs.slice();
  els.chatTitle.textContent = 'Previous Chat';
  timeline.length = 0;
  const openPromise = ctrl.openFavorite(nativeItem);
  assert.equal(loadingActive, true);
  assert.equal(els.chatTitle.textContent, 'Twins agent');
  assert.equal(state.messages.length, 0);
  assert.deepEqual(timeline, ['closeSidebar', 'loading:true', 'render:0']);
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].route, '/api/sessions');
  pendingPosts.shift().resolve({ session: { sessionId: 'native_9', hostId: 'h2', dshSessionId: 'dsh_9', title: 'Twins agent' } });
  await openPromise;
  assert.equal(state.activeSessionId, 'native_9');

  // 3) Failed unbound open restores prior messages and chat title and clears loading
  state.sessions = state.sessions.filter((s) => s.sessionId !== 'native_9');
  state.activeSessionId = 'prev';
  state.messages = prevMsgs.slice();
  els.chatTitle.textContent = 'Previous Chat';
  timeline.length = 0;
  const failPromise = ctrl.openFavorite(nativeItem);
  assert.equal(loadingActive, true);
  assert.equal(state.messages.length, 0);
  pendingPosts.shift().reject(Object.assign(new Error('network'), { status: 500 }));
  await failPromise;
  assert.equal(loadingActive, false);
  assert.equal(els.chatTitle.textContent, 'Previous Chat');
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].messageId, 'm1');
  assert.equal(ctrl.currentFavorites().error, 'favoriteOpenError');

  // 4) Overlapping double-click where first request 404s clears openIntent AND ends loading with prior state restored
  const first404 = ctrl.openFavorite(nativeItem);
  const secondOverlap = ctrl.openFavorite(nativeItem);
  assert.equal(loadingActive, true);
  pendingPosts.shift().reject(Object.assign(new Error('not found'), { status: 404 }));
  await first404;
  assert.equal(loadingActive, false);
  assert.equal(els.chatTitle.textContent, 'Previous Chat');
  assert.equal(state.messages.length, 1);
  pendingPosts.shift().resolve({ session: { sessionId: 'native_9', hostId: 'h2', dshSessionId: 'dsh_9', title: 'Twins agent' } });
  await secondOverlap;
  assert.equal(loadingActive, false);
  assert.equal(state.activeSessionId, 'prev');
});

test('startNewSessionFromFavorite launches a fresh session in the same host and workspace and favorites it by default', async () => {
  const favoritesSrc = fs.readFileSync(new URL('../../web/favorites.js', import.meta.url), 'utf8');
  const state = { member: { memberId: 'owner' }, selectedHostId: '', activeSessionId: '' };
  const created = [];
  const favoriteEdits = [];
  let sidebarClosed = 0;
  let rendered = 0;
  let nextSessionNum = 0;
  let failFavoriteEdit = null;
  const win = {};
  const context = vm.createContext({ window: win, localStorage: { getItem: () => null, setItem: () => {} }, navigator: { onLine: true } });
  vm.runInContext(favoritesSrc, context, { filename: 'web/favorites.js' });
  let failNext = false;
  let releasePending = null;
  let items = [];
  let revision = 1;
  const ctrl = win.HubFavorites.createFavoritesController({
    state, els: {}, embedMode: false, nav: (k) => k,
    api: async (url, opts) => {
      const body = JSON.parse(opts.body);
      favoriteEdits.push({ url, body });
      if (failFavoriteEdit) {
        const err = failFavoriteEdit;
        failFavoriteEdit = null;
        throw err;
      }
      revision += 1;
      const [sessionId] = JSON.parse(body.key);
      items = [...items, { key: body.key, sessionId, hostId: 'h1', title: '新对话', online: true }];
      return { favorites: { memberId: 'owner', revision, items } };
    },
    createNewSession: async (opts) => {
      if (releasePending) await new Promise((resolve) => { releasePending = resolve; });
      if (failNext) throw new Error('boom');
      nextSessionNum += 1;
      const session = { sessionId: `s_${nextSessionNum}`, hostId: opts.hostId };
      state.activeSessionId = session.sessionId;
      created.push({ ...opts });
      return session;
    },
    toggleSidebar: (open) => { if (open === false) sidebarClosed += 1; },
    renderSessions: () => { rendered += 1; },
    refreshSessionsStatus: async () => {},
  });
  ctrl.currentFavorites().snapshot = { memberId: 'owner', revision, items };
  await ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub', online: true });
  assert.equal(state.selectedHostId, 'h1');
  assert.deepEqual(created, [{ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub' }]);
  assert.equal(favoriteEdits.length, 1);
  assert.equal(favoriteEdits[0].url, '/api/session-favorites');
  assert.deepEqual(favoriteEdits[0].body, {
    key: JSON.stringify(['s_1']), action: 'add', memberId: 'owner', revision: 1,
  });
  assert.equal(ctrl.currentFavorites().selectedKey, JSON.stringify(['s_1']));
  assert.equal(ctrl.currentFavorites().expanded, false);
  assert.equal(sidebarClosed, 1);

  await ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: '__ungrouped__', workspaceTitle: '未分组会话', online: true });
  assert.deepEqual(created[1], { hostId: 'h1', workspaceId: '', workspaceTitle: '' });
  assert.deepEqual(favoriteEdits[1].body, {
    key: JSON.stringify(['s_2']), action: 'add', memberId: 'owner', revision: 2,
  });
  assert.equal(sidebarClosed, 2);

  releasePending = () => {};
  const first = ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub', online: true });
  const duplicate = ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub', online: true });
  const resolveFirst = releasePending;
  releasePending = null;
  resolveFirst();
  await Promise.all([first, duplicate]);
  assert.equal(created.length, 3);
  assert.equal(favoriteEdits.length, 3);
  assert.equal(sidebarClosed, 3);

  await ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub', online: false });
  assert.equal(created.length, 3);

  // Expanding when adding a 9th favorite so the newly created session is immediately visible
  items = Array.from({ length: 8 }, (_, idx) => ({
    key: JSON.stringify([`existing_${idx}`]), sessionId: `existing_${idx}`, hostId: 'h1', title: `Fav ${idx}`, online: true,
  }));
  revision = 10;
  ctrl.currentFavorites().snapshot = { memberId: 'owner', revision, items };
  ctrl.currentFavorites().expanded = false;
  await ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub', online: true });
  assert.equal(ctrl.currentFavorites().expanded, true);
  assert.equal(ctrl.currentFavorites().selectedKey, JSON.stringify(['s_4']));

  // Favorite save failure preserves the created session and surfaces the favorite error without claiming chat creation failed
  failFavoriteEdit = Object.assign(new Error('limit'), { code: 'FAVORITES_LIMIT_UNAVAILABLE' });
  await ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'web-agent-hub', online: true });
  assert.equal(created.length, 5);
  assert.equal(ctrl.currentFavorites().error, 'favoriteLimit');
  assert.equal(ctrl.currentFavorites().canClearUnavailable, true);
  assert.equal(sidebarClosed, 5);

  failNext = true;
  const editsBeforeCreateFailure = favoriteEdits.length;
  await ctrl.startNewSessionFromFavorite({ hostId: 'h1', workspaceId: '', workspaceTitle: '', online: true });
  assert.equal(favoriteEdits.length, editsBeforeCreateFailure);
  assert.equal(ctrl.currentFavorites().error, 'favoriteNewChatError');
  assert.ok(rendered >= 2);
});

test('startNewSessionFromFavorite inherits the source session model preference across live, pending, and projected states', async () => {
  const favoritesSrc = fs.readFileSync(new URL('../../web/favorites.js', import.meta.url), 'utf8');
  const pendingBySession = new Map();
  const state = {
    member: { memberId: 'owner' },
    selectedHostId: '',
    activeSessionId: '',
    sessions: [
      {
        sessionId: 'src_pinned',
        hostId: 'h1',
        chatPreferences: { model: { revision: 2, value: { mode: 'pinned', id: 'claude-opus-4.6' } } },
      },
      {
        sessionId: 'src_auto',
        hostId: 'h1',
        chatPreferences: { model: { revision: 1, value: { mode: 'automatic' } } },
      },
      {
        sessionId: 'src_legacy',
        hostId: 'h1',
        preferredModel: 'gpt-5.4',
      },
    ],
  };
  const created = [];
  let revision = 1;
  let items = [];
  let nextNum = 0;
  const win = {};
  const context = vm.createContext({ window: win, localStorage: { getItem: () => null, setItem: () => {} }, navigator: { onLine: true } });
  vm.runInContext(favoritesSrc, context, { filename: 'web/favorites.js' });
  const ctrl = win.HubFavorites.createFavoritesController({
    state, els: {}, embedMode: false, nav: (k) => k,
    api: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      revision += 1;
      const [sessionId] = JSON.parse(body.key);
      items = [...items, { key: body.key, sessionId, hostId: 'h1', title: '新对话', online: true }];
      return { favorites: { memberId: 'owner', revision, items } };
    },
    createNewSession: async (opts) => {
      nextNum += 1;
      created.push({ ...opts });
      return { sessionId: `new_${nextNum}`, hostId: opts.hostId };
    },
    toggleSidebar: () => {},
    renderSessions: () => {},
    refreshSessionsStatus: async () => {},
    getPendingModelPreference: (sessionId) => pendingBySession.get(sessionId) || null,
  });
  ctrl.currentFavorites().snapshot = { memberId: 'owner', revision, items };

  // 1. Live state.sessions pinned model takes precedence over stale projected item.modelPreference
  await ctrl.startNewSessionFromFavorite({
    sessionId: 'src_pinned', hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'repo', online: true,
    modelPreference: { mode: 'pinned', id: 'older-model' },
  });
  assert.deepEqual({ ...created[0].modelPreference }, { mode: 'pinned', id: 'claude-opus-4.6' });

  // 2. Pending in-flight model preference overrides saved state.sessions preference
  pendingBySession.set('src_pinned', { mode: 'pinned', id: 'gemini-4-neon' });
  await ctrl.startNewSessionFromFavorite({
    sessionId: 'src_pinned', hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'repo', online: true,
  });
  assert.deepEqual({ ...created[1].modelPreference }, { mode: 'pinned', id: 'gemini-4-neon' });
  pendingBySession.clear();

  // 3. Explicit automatic preference is carried over
  await ctrl.startNewSessionFromFavorite({
    sessionId: 'src_auto', hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'repo', online: true,
  });
  assert.deepEqual({ ...created[2].modelPreference }, { mode: 'automatic' });

  // 4. Legacy preferredModel falls back to pinned preference
  await ctrl.startNewSessionFromFavorite({
    sessionId: 'src_legacy', hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'repo', online: true,
  });
  assert.deepEqual({ ...created[3].modelPreference }, { mode: 'pinned', id: 'gpt-5.4' });

  // 5. Projected item.modelPreference is used when source session is not in state.sessions
  await ctrl.startNewSessionFromFavorite({
    sessionId: 'unloaded_session', hostId: 'h1', workspaceId: 'ws-1', workspaceTitle: 'repo', online: true,
    modelPreference: { mode: 'pinned', id: 'gpt-6-astra' },
  });
  assert.deepEqual({ ...created[4].modelPreference }, { mode: 'pinned', id: 'gpt-6-astra' });
});

test('sidebar identifies execution children by their canonical work-order binding, not titles or source links', () => {
  const context = vm.createContext({});
  vm.runInContext(app.slice(app.indexOf('  function isWorkOrderExecutionSession('),
    app.indexOf('  function getCurrentSuperMasterSession(')), context);
  const matches = context.isWorkOrderExecutionSession;
  const binding = { workOrderId: 'order', workOrderRoomId: 'sm' };
  assert.equal(matches({ kind: 'single', ...binding, title: 'Renamed child' }), true);
  assert.equal(matches({ title: '[派单] Visible chat', sourceSessionId: 'sm' }), false);
  assert.equal(matches({ workOrderId: 'order' }), false);
  assert.equal(matches({ kind: 'room', ...binding }), false);
  assert.equal(matches({ isSuperMaster: true, ...binding }), false);
});

test('favorites section sorts items by most recently updated first using live session timestamps with stable tie-breaking', () => {
  const favoritesSrc = fs.readFileSync(new URL('../../web/favorites.js', import.meta.url), 'utf8');
  const makeEl = (tag) => ({
    tag, className: '', dataset: {}, children: [], attrs: {}, textContent: '', title: '',
    appendChild(c) { this.children.push(c); return c; },
    append(...cs) { this.children.push(...cs); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener() {},
    classList: { add() {}, toggle() {} },
  });
  const win = {};
  const context = vm.createContext({
    window: win,
    document: { createElement: makeEl, createElementNS: (_ns, t) => makeEl(t) },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { onLine: true },
  });
  vm.runInContext(favoritesSrc, context, { filename: 'web/favorites.js' });
  const bindings = [];
  const state = {
    member: { memberId: 'owner' },
    sessions: [
      { sessionId: 's-live-newer', updatedAt: '2026-12-25T15:10:00Z' },
    ],
  };
  const ctrl = win.HubFavorites.createFavoritesController({
    state,
    els: {},
    embedMode: false,
    api: async () => ({ favorites: { memberId: 'owner', revision: 2, items: [] } }),
    nav: (k) => k,
    renderSessions: () => {},
    refreshSessionsStatus: async () => {},
    createSidebarSection: () => ({ section: makeEl('section') }),
    createSidebarSessionMeta: () => makeEl('span'),
    createSidebarLeadingIcon: () => makeEl('span'),
    createActionSvg: () => makeEl('svg'),
    resolveUnifiedSessionStatus: () => ({ state: 'idle', label: 'idle' }),
    formatRelativeTime: (ts) => ts || '',
    createDragHandleIcon: (label) => ({ ...makeEl('span'), label }),
    bindSidebarReorder: (cfg) => bindings.push(cfg),
  });
  ctrl.currentFavorites().snapshot = {
    memberId: 'owner',
    revision: 1,
    items: [
      { key: 'fav-old', sessionId: 's-old', hostId: 'h1', title: 'Old', updatedAt: '2026-12-24T10:00:00Z', online: true },
      { key: 'fav-none-1', sessionId: 's-none-1', hostId: 'h1', title: 'NoTimeA', online: true },
      { key: 'fav-live', sessionId: 's-live-newer', hostId: 'h1', title: 'LiveNewer', updatedAt: '2026-12-24T12:00:00Z', online: true },
      { key: 'fav-mid', sessionId: 's-mid', hostId: 'h1', title: 'Mid', updatedAt: '2026-12-25T14:00:00Z', online: true },
      { key: 'fav-none-2', sessionId: 's-none-2', hostId: 'h1', title: 'NoTimeB', online: true },
    ],
  };
  ctrl.setCollapsed(false);
  const section = ctrl.renderSection(null);
  const renderedTitles = section.children
    .filter((el) => el.className === 'favorite-item')
    .map((group) => group.children[0].children[0].children[1].children[0].children[0].textContent);
  assert.deepEqual(renderedTitles, ['LiveNewer', 'Mid', 'Old', 'NoTimeA', 'NoTimeB']);
  assert.equal(bindings.length, 0, 'auto-sorted favorites should not bind manual drag-and-drop handles');

  // With >8 favorites collapsed, active-favorite matching follows sorted visibility (top 8), not raw index.
  const tenItems = Array.from({ length: 10 }, (_, i) => ({
    key: `fav-${i}`,
    sessionId: `s-${i}`,
    hostId: 'h1',
    title: `Item ${i}`,
    updatedAt: `2026-12-25T10:${String(i).padStart(2, '0')}:00Z`,
    online: true,
  }));
  ctrl.currentFavorites().snapshot = { memberId: 'owner', revision: 2, items: tenItems };
  ctrl.currentFavorites().expanded = false;
  // Raw index 9 has the newest timestamp -> sorted index 0 (visible in top 8).
  ctrl.currentFavorites().selectedKey = 'fav-9';
  assert.equal(ctrl.isFavoriteSelected(true, { sessionId: 's-9' }), true);
  // Raw index 0 has the oldest timestamp -> sorted index 9 (hidden behind "show more").
  ctrl.currentFavorites().selectedKey = 'fav-0';
  assert.equal(ctrl.isFavoriteSelected(true, { sessionId: 's-0' }), false);
});

test('host status shows only connectivity and the active turn count', () => {
  const context = vm.createContext({});
  vm.runInContext(app.slice(app.indexOf('  function hostActivityLabel('),
    app.indexOf('  function pickHighestSessionStatus(')), context);
  for (const [online, activeTurnsCount, label] of [
    [false, 16, '离线'], [true, 0, '在线'], [true, 1, '运行 1'],
    [true, 4, '运行 4'], [true, 8, '运行 8'], [true, 16, '运行 16'],
  ]) {
    assert.equal(context.hostActivityLabel({ online, activeTurnsCount, maxRecommendedConcurrency: 4 }), label);
  }
  assert.equal(context.hostActivityLabel({ online: true, busy: true, activeTurnsCount: null }), '在线');
});

function hostUpdateFixture() {
  const element = () => {
    const classes = new Set();
    return {
      dataset: {},
      classList: {
        add: (value) => classes.add(value),
        remove: (value) => classes.delete(value),
        contains: (value) => classes.has(value),
        toggle: (value, force) => force ? classes.add(value) : classes.delete(value),
      },
    };
  };
  const els = Object.fromEntries([
    'hostUpdateBanner', 'hostUpdateText', 'hostUpdateRemoteBtn', 'hostUpdateGuideBtn',
    'hostUpdateModal', 'hostUpdateModalMeta',
  ].map((key) => [key, element()]));
  const state = { member: { role: 'owner' }, dismissedHostUpdates: new Set() };
  const context = vm.createContext({
    els, state,
    findSameMachineHelperHost: () => null,
    buildHostUpgradeHint: () => '',
    buildHostUpgradeCommand: () => '',
    buildPeerUpgradePrompt: () => '',
    toggleSidebar: () => {},
  });
  const modalStart = hostUpdateUi.indexOf('    function openHostUpdateModal(');
  const modalEnd = hostUpdateUi.search(/\r?\n    return \{/);
  assert.ok(modalStart >= 0 && modalEnd > modalStart);
  vm.runInContext(hostUpdateUi.slice(modalStart, modalEnd), context);
  const host = {
    hostId: 'host-0', online: true, updateAvailable: true, adapterType: 'copilot-cli',
    version: '0.2.123', recommendedVersion: '0.2.124', recommendedSha: 'abc123456789',
    controlPlane: { autoUpdateEnabled: true },
    updateStatus: { managed: true, mode: 'http' },
  };
  return { ...context, host };
}

test('offline hosts with updateAvailable do not trigger sidebar or settings update badges', () => {
  assert.equal(hostUpdateUi.includes('state.hosts.filter((h) => h && h.online && h.updateAvailable)'), true);
  assert.equal(app.includes('mGroup.hosts.filter((h) => h && h.online && h.updateAvailable)'), true);
  const fnStart = hostUpdateUi.indexOf('    function renderDevicesUpdateBadge(');
  const fnEnd = hostUpdateUi.indexOf('    function normalizeMachineKey(');
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const classes = new Set();
  const devicesBtn = {
    title: '',
    attrs: {},
    classList: {
      toggle(cls, force) { if (force) classes.add(cls); else classes.delete(cls); },
      contains(cls) { return classes.has(cls); },
    },
    setAttribute(k, v) { this.attrs[k] = v; },
  };
  const state = {
    hosts: [
      { hostId: 'offline-1', online: false, updateAvailable: true },
      { hostId: 'online-current', online: true, updateAvailable: false },
    ],
  };
  const ctx = vm.createContext({ els: { devicesBtn }, state, nav: (k, n) => `${k}:${n ?? ''}` });
  vm.runInContext(hostUpdateUi.slice(fnStart, fnEnd), ctx);
  ctx.renderDevicesUpdateBadge();
  assert.equal(devicesBtn.classList.contains('has-update'), false);

  state.hosts.push({ hostId: 'online-outdated', online: true, updateAvailable: true });
  ctx.renderDevicesUpdateBadge();
  assert.equal(devicesBtn.classList.contains('has-update'), true);
});

test('DeviceWorkspaceUi groups compute hosts by active LAN relay machine, hides unrelated offline hosts, and recommends same-machine compute on relay switch', () => {
  const dwSrc = fs.readFileSync(new URL('../../web/device-workspace.js', import.meta.url), 'utf8');
  const win = {};
  const ctx = vm.createContext({ window: win, document: { createElement: () => ({}) } });
  vm.runInContext(dwSrc, ctx);
  const { groupComputeHostsByRelay, resolveRelayMachineName } = win.DeviceWorkspaceUi;

  const device = {
    relayMode: 'lan',
    preferredRelayHostId: 'stackchan-dell-7400',
    activeRelay: 'dell-7400',
    relays: [
      { hostId: 'stackchan-dell-7400', displayName: 'dell-7400', online: true, hardwareCount: 1 },
      { hostId: 'stackchan-lochen', displayName: 'lochen', online: true, hardwareCount: 0 },
    ],
  };
  const hosts = [
    { hostId: 'desktop-corp', displayName: '公司台式机', machine: 'DESKTOP-75CQMHL', runtimeTag: 'Copilot', osTag: 'Windows', online: true },
    { hostId: 'home-dell-7400-copilot', displayName: 'home-dell-7400-copilot', machine: 'dell-7400', runtimeTag: 'Copilot', osTag: 'Linux', online: true },
    { hostId: 'home-dell-7400-dsh', displayName: 'home-dell-7400-dsh', machine: 'dell-7400', runtimeTag: 'DSH', osTag: 'Linux', online: true },
    { hostId: 'home-copilot', displayName: '家里的github copilot', machine: 'lochen', runtimeTag: 'Copilot', osTag: 'Windows', online: true },
    { hostId: 'home-dsh', displayName: '家里 DSH 助手', machine: 'LAPTOP-NKJ377HB', runtimeTag: 'DSH', osTag: 'Windows', online: false },
  ];

  assert.equal(resolveRelayMachineName(device), 'dell-7400');
  const g1 = groupComputeHostsByRelay(device, hosts, 'home-dell-7400-dsh');
  assert.equal(g1.relayMachine, 'dell-7400');
  assert.deepEqual(Array.from(g1.sameMachine, (h) => h.hostId), ['home-dell-7400-copilot', 'home-dell-7400-dsh']);
  assert.deepEqual(Array.from(g1.otherOnline, (h) => h.hostId), ['desktop-corp', 'home-copilot']);
  assert.equal(g1.offlineBound, null, 'unrelated offline hosts must be hidden');
  assert.equal(g1.recommendedHostId, 'home-dell-7400-dsh', 'prefer same-machine online DSH host');

  // Bound offline host is preserved in offlineBound so selection is not lost
  const gOffline = groupComputeHostsByRelay(device, hosts, 'home-dsh');
  assert.equal(gOffline.offlineBound?.hostId, 'home-dsh');

  // Switching LAN relay to lochen recommends lochen same-machine host
  const gSwitch = groupComputeHostsByRelay(device, hosts, 'home-dell-7400-dsh', { mode: 'lan', relayHostId: 'stackchan-lochen' });
  assert.equal(gSwitch.relayMachine, 'lochen');
  assert.deepEqual(Array.from(gSwitch.sameMachine, (h) => h.hostId), ['home-copilot']);
  assert.equal(gSwitch.recommendedHostId, 'home-copilot');

  // Default auto LAN mode (preferredRelayHostId='') with object-shaped device.activeRelay from /api/devices
  const autoLanDevice = {
    relayMode: 'lan',
    preferredRelayHostId: '',
    activeRelay: { relayId: 'stackchan-dell-7400', hostId: 'stackchan-dell-7400', displayName: 'dell-7400', online: true },
    relays: device.relays,
  };
  assert.equal(resolveRelayMachineName(autoLanDevice), 'dell-7400');
  const gAuto = groupComputeHostsByRelay(autoLanDevice, hosts, '');
  assert.equal(gAuto.relayMachine, 'dell-7400');
  assert.deepEqual(Array.from(gAuto.sameMachine, (h) => h.hostId), ['home-dell-7400-copilot', 'home-dell-7400-dsh']);
  assert.equal(gAuto.recommendedHostId, 'home-dell-7400-dsh');

  // Cloud relay disables same-machine grouping while still hiding offline hosts
  const gCloud = groupComputeHostsByRelay(device, hosts, '', { mode: 'cloud', relayHostId: '' });
  assert.equal(gCloud.relayMachine, '');
  assert.equal(gCloud.sameMachine.length, 0);
  assert.equal(gCloud.otherOnline.length, 4);
  assert.equal(gCloud.offlineBound, null);

  // Orthogonal Host x Transport Path controls (#1237)
  const makeNode = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tag, className: '', textContent: '', value: '', selected: false, disabled: false, children: [],
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k); },
      append(...items) { this.children.push(...items); },
      appendChild(item) { this.children.push(item); return item; },
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      trigger(ev) { listeners.get(ev)?.(); },
    };
    return node;
  };
  const win2 = {};
  vm.runInContext(dwSrc, vm.createContext({ window: win2, document: { createElement: (t) => makeNode(t) } }));
  const events = [];
  const dualDevice = {
    relayMode: 'auto',
    preferredRelayHostId: 'home-dell-7400-copilot',
    activeRelay: { relayId: 'stackchan-dell-7400', hostId: 'home-dell-7400-copilot', displayName: 'dell-7400', online: true },
    relays: [
      { relayId: 'stackchan-dell-7400', hostId: 'home-dell-7400-copilot', displayName: 'dell-7400', lanUrl: 'http://192.168.31.150:18790', publicUrl: 'https://sc.cloga.cc', online: true, hardwareCount: 1 },
      { relayId: 'stackchan-home-pc', hostId: 'home-copilot', displayName: 'home-pc', lanUrl: 'http://192.168.31.80:18790', publicUrl: '', online: true, hardwareCount: 0 },
    ],
  };
  const splitRow = win2.DeviceWorkspaceUi.buildRelayModeRow(dualDevice, {
    onChange: (mode, hostId) => events.push({ mode, hostId }),
  });
  assert.match(splitRow.className, /device-config-split/);
  const hostSelect = splitRow.children[0].children[1];
  const modeSelect = splitRow.children[1].children[1];
  assert.equal(hostSelect.getAttribute('data-device-relay-host-select'), '');
  assert.equal(modeSelect.getAttribute('data-device-relay-mode-select'), '');
  assert.ok(hostSelect.children.some((o) => o.value === 'home-dell-7400-copilot' && o.textContent.includes('LAN+公网')));
  assert.ok(hostSelect.children.some((o) => o.value === 'home-copilot' && o.textContent.includes('仅LAN')));
  assert.deepEqual(modeSelect.children.map((o) => o.value), ['auto', 'lan', 'cloud']);

  // Switching transport path to cloud preserves selected host
  hostSelect.value = 'home-dell-7400-copilot';
  modeSelect.value = 'cloud';
  modeSelect.trigger('change');
  assert.deepEqual(events.at(-1), { mode: 'cloud', hostId: 'home-dell-7400-copilot' });

  // formatRelayPillText reflects auto / lan / cloud modes accurately
  assert.equal(win2.DeviceWorkspaceUi.formatRelayPillText(dualDevice), '自动 · dell-7400');
  assert.equal(win2.DeviceWorkspaceUi.formatRelayPillText({ ...dualDevice, relayMode: 'cloud', activeRelay: null }), '公网 · dell-7400');
  assert.equal(win2.DeviceWorkspaceUi.resolveRelayMachineName(dualDevice, { mode: 'cloud', relayHostId: 'home-dell-7400-copilot' }), 'dell-7400');
});

test('host update deferrals stay compact and explain the delay in the tooltip', () => {
  const { els, host, renderHostUpdateBanner, state } = hostUpdateFixture();
  for (const role of ['owner', 'member']) {
    state.member.role = role;
    for (const [lastError, detail] of [
      ['active-turns', '有进行中任务，空闲后自动升级'],
      ['busy-or-stopped', '升级检查进行中'],
      ['status-unavailable', '节点正忙暂未回包，稍后自动重试'],
    ]) {
      renderHostUpdateBanner({ ...host, updateStatus: { ...host.updateStatus, lastError } });
      assert.ok(els.hostUpdateBanner.classList.contains('is-auto-update'), lastError);
      assert.equal(els.hostUpdateGuideBtn.textContent, '空闲自动升 v0.2.124');
      assert.ok(els.hostUpdateGuideBtn.title.includes(detail), `${role}: ${lastError}`);
      assert.ok(els.hostUpdateRemoteBtn.classList.contains('hidden'));
    }
  }
});

test('DeviceWorkspaceUi.getPresenceLabels unifies online labels to Online / 在线 across all device types (#1581)', () => {
  const dwSrc = fs.readFileSync(new URL('../../web/device-workspace.js', import.meta.url), 'utf8');
  const win = {};
  vm.runInContext(dwSrc, vm.createContext({ window: win, document: { createElement: () => ({}) } }));
  const { getPresenceLabels } = win.DeviceWorkspaceUi;

  for (const [kind, expectedHw] of [
    ['stackchan', '已连 1 台 StackChan'],
    ['camera', '已连摄像头'],
    ['mobile_robot', '已连 1 台硬件'],
    ['custom_sensor', '已连 1 台硬件'],
  ]) {
    const dev = { kind, online: true, hardwareCount: 1 };
    const zh = getPresenceLabels(dev, false);
    const en = getPresenceLabels(dev, true);
    assert.equal(zh.presence, 'online');
    assert.equal(zh.sidebar, '在线', `${kind} zh sidebar should be 在线`);
    assert.equal(zh.badge, '在线', `${kind} zh badge should be 在线`);
    assert.equal(zh.hardware, expectedHw);
    assert.equal(en.sidebar, 'Online', `${kind} en sidebar should be Online`);
  }

  // Multi-hardware count uses uniform "{N} 台在线" / "{N} online" across device kinds
  assert.equal(getPresenceLabels({ kind: 'stackchan', online: true, hardwareCount: 2 }, false).sidebar, '2 台在线');
  assert.equal(getPresenceLabels({ kind: 'stackchan', online: true, hardwareCount: 2 }, true).sidebar, '2 online');
  assert.equal(getPresenceLabels({ kind: 'mobile_robot', online: true, hardwareCount: 2 }, true).sidebar, '2 online');
  assert.equal(getPresenceLabels({ kind: 'mobile_robot', online: true, hardwareCount: 2 }, false).hardware, '已连 2 台硬件');

  // Non-online states remain consistent and non-StackChan devices avoid StackChan-specific hardware copy
  const readyStackChan = getPresenceLabels({ kind: 'stackchan', online: true, hardwareCount: 0, hardwareReachable: true }, false);
  const readyRover = getPresenceLabels({ kind: 'mobile_robot', online: true, hardwareCount: 0, hardwareReachable: true }, true);
  assert.equal(readyStackChan.sidebar, '待命');
  assert.equal(readyStackChan.hardware, '局域网在线（唤醒秒连）');
  assert.equal(readyRover.sidebar, 'Standby');
  assert.equal(readyRover.hardware, '局域网在线（待命）');
  assert.equal(getPresenceLabels({ kind: 'mobile_robot', online: true, hardwareCount: 0 }, true).sidebar, 'Idle');
  assert.equal(getPresenceLabels({ kind: 'mobile_robot', online: false, hardwareCount: 0 }, true).sidebar, 'Offline');
});

test('host update failures and stale deferrals expand and expose owner actions', () => {
  const { els, host, renderHostUpdateBanner } = hostUpdateFixture();
  for (const [lastError, updateStale, detail] of [
    ['dirty-worktree', false, '工作区有未提交改动'],
    ['Network install failed', false, 'Network install failed'],
    ['active-turns', true, '有进行中任务'],
    ['', true, 'CDN 自动托管'],
  ]) {
    renderHostUpdateBanner({ ...host, updateStale, updateStatus: { ...host.updateStatus, lastError } });
    assert.ok(!els.hostUpdateBanner.classList.contains('is-auto-update'), lastError || 'stale');
    assert.ok(els.hostUpdateText.textContent.includes(detail));
    assert.ok(!els.hostUpdateRemoteBtn.classList.contains('hidden'));
    assert.equal(els.hostUpdateGuideBtn.textContent, '升级指南');
  }
});

test('host update labels show the build for equal semvers and preserve real version transitions', () => {
  const { els, host, openHostUpdateModal, renderHostUpdateBanner } = hostUpdateFixture();
  for (const version of ['0.2.124', 'v0.2.124+previous']) {
    const sameVersion = { ...host, version };
    renderHostUpdateBanner(sameVersion);
    openHostUpdateModal(sameVersion);
    for (const label of [els.hostUpdateText.textContent, els.hostUpdateGuideBtn.textContent,
      els.hostUpdateGuideBtn.title, els.hostUpdateModalMeta.textContent]) {
      assert.match(label, /v0\.2\.124 新构建 #abc1234\b/);
      assert.doesNotMatch(label, /→/);
    }
  }
  renderHostUpdateBanner({ ...host, version: host.recommendedVersion, recommendedSha: undefined });
  assert.equal(els.hostUpdateGuideBtn.textContent, '空闲自动升 v0.2.124 新构建');
  renderHostUpdateBanner(host);
  assert.match(els.hostUpdateGuideBtn.title, /v0\.2\.123 → v0\.2\.124/);
});

test('host update dismissal is pinned to one build and the sidebar can reopen it', () => {
  const { els, host, renderHostUpdateBanner, showHostUpdateFromSidebar, state } = hostUpdateFixture();
  const firstBuild = { ...host, version: host.recommendedVersion };
  const secondBuild = { ...firstBuild, recommendedSha: 'abc123400000' };
  renderHostUpdateBanner(firstBuild);
  const { dismissKey } = els.hostUpdateBanner.dataset;
  assert.ok(dismissKey.endsWith(`:${firstBuild.recommendedSha}`));
  state.dismissedHostUpdates.add(dismissKey);
  renderHostUpdateBanner(firstBuild);
  assert.ok(els.hostUpdateBanner.classList.contains('hidden'));
  renderHostUpdateBanner(secondBuild);
  assert.ok(!els.hostUpdateBanner.classList.contains('hidden'));
  assert.notEqual(els.hostUpdateBanner.dataset.dismissKey, dismissKey);
  showHostUpdateFromSidebar(firstBuild);
  assert.ok(!state.dismissedHostUpdates.has(dismissKey));
  assert.ok(!els.hostUpdateBanner.classList.contains('hidden'));
  assert.equal(els.hostUpdateBanner.dataset.dismissKey, dismissKey);
});

const helpers = `globalThis.window ??= {};
${executionTrace}
Object.assign(globalThis, window.HubExecutionTrace);
${app.slice(app.indexOf('  function executionTraceStorageKey('), app.indexOf('  const embedParams'))}`;
const ownershipContext = vm.createContext({});
vm.runInContext(app.slice(app.indexOf('  function getWorkOrderNoticeOwnership('),
  app.indexOf('  function applyWorkOrderNoticeOwnership(')), ownershipContext);
const ownership = (meta, live) => ownershipContext.getWorkOrderNoticeOwnership(meta, live);

test('active session stream start and clear trigger sidebar re-render without spamming on deltas', () => {
  let renderCount = 0;
  const state = {
    activeSessionId: 's-active',
    sessions: [{ sessionId: 's-active', hostId: 'h1' }],
    sessionStreams: new Map(),
  };
  const context = vm.createContext({
    state,
    Date,
    Number,
    Array,
    Boolean,
    Math,
    JSON,
    restoreExecutionTraceSnapshot: () => null,
    normalizeExecutionStep: (s) => s,
    traceCount: (s) => (Array.isArray(s?.tools) ? s.tools.length : 0),
    computeMessagesRenderSignature: (arr) => JSON.stringify(arr),
    persistExecutionTraceSnapshot: () => {},
    applyActiveStreamSnapshot: () => {},
    isDesktopMirrorTurn: () => false,
    retireTraceTurn: () => {},
    rememberCompletedTrace: () => {},
    renderSessions: () => { renderCount += 1; },
  });
  const upsertSrc = app.slice(app.indexOf('  function upsertSessionStream('), app.indexOf('  const SESSION_READ_STORAGE_KEY'));
  const clearSrc = app.slice(app.indexOf('  function clearSessionStream('), app.indexOf('  // Keep the handoff available'));
  vm.runInContext(`${upsertSrc}\n${clearSrc}`, context);

  context.upsertSessionStream('s-active', (cur) => ({ ...cur, turnId: 't1', text: 'hello' }), 't1');
  assert.equal(renderCount, 1, 'starting a live stream for the active session must refresh sidebar status');

  context.upsertSessionStream('s-active', (cur) => ({ ...cur, turnId: 't1', text: 'hello world' }), 't1');
  assert.equal(renderCount, 1, 'subsequent deltas on an already-streaming session must not re-render sidebar');

  context.clearSessionStream('s-active', { expectedTurnId: 't1' });
  assert.equal(renderCount, 2, 'clearing the active session stream must refresh sidebar status');

  context.clearSessionStream('s-active', { expectedTurnId: 't1' });
  assert.equal(renderCount, 2, 'clearing an already-absent stream must not re-render sidebar');
});

test('HubChiefHandoff formats handoff draft and forwards assistant messages into Chief composer', async () => {
  const chiefHandoffSrc = fs.readFileSync(new URL('../../web/chief-handoff.js', import.meta.url), 'utf8');
  const win = {};
  vm.runInContext(chiefHandoffSrc, vm.createContext({ window: win }));
  const { canForwardMessageToChief, buildChiefHandoffDraft, forwardMessageToChief } = win.HubChiefHandoff;

  const ordinarySession = { sessionId: 's_1', hostId: 'home-copilot', title: 'Sync PR #62', workspaceTitle: 'agent-practices' };
  const chiefSession = { sessionId: 's_chief', isSuperMaster: true, title: 'Chief' };
  const assistantMsg = { role: 'assistant', content: '请帮我把 agent-practices PR #62 同步到所有宿主机' };

  assert.equal(canForwardMessageToChief({ message: assistantMsg, activeSession: ordinarySession, hasChiefTarget: true }), true);
  assert.equal(canForwardMessageToChief({ message: assistantMsg, activeSession: chiefSession, hasChiefTarget: true }), false);
  assert.equal(canForwardMessageToChief({ message: { role: 'user', content: 'hi' }, activeSession: ordinarySession, hasChiefTarget: true }), false);

  const draft = buildChiefHandoffDraft({ message: assistantMsg, sourceSession: ordinarySession, refUrl: 'https://ai.cloga.cc/?session=s_1' });
  assert.match(draft, /\[来自会话转交\]/);
  assert.match(draft, /Sync PR #62/);
  assert.match(draft, /https:\/\/ai\.cloga\.cc\/\?session=s_1/);
  assert.match(draft, /PR #62 同步到所有宿主机/);

  let selectedId = '';
  let savedDraft = null;
  let toastText = '';
  let focused = false;
  const input = { value: '已有草稿', focus() { focused = true; }, dispatchEvent() {} };
  await forwardMessageToChief({
    message: assistantMsg,
    sourceSession: ordinarySession,
    buildMessageReferenceUrl: () => 'https://ai.cloga.cc/?session=s_1',
    getCurrentSuperMasterSession: () => chiefSession,
    selectSession: async (id) => { selectedId = id; },
    promptInput: () => input,
    saveDraft: (sid, val) => { savedDraft = { sid, val }; },
    showToast: (msg) => { toastText = msg; },
    chiefLabel: 'Chief',
  });
  assert.equal(selectedId, 's_chief');
  assert.equal(focused, true);
  assert.ok(input.value.startsWith('已有草稿\n\n[来自会话转交]'));
  assert.equal(savedDraft?.sid, 's_chief');
  assert.match(toastText, /Chief/);
});

test('metadata-only Super Master reset notices can anchor a timeline receipt', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  const reset = { role: 'system', turnId: 'reset', resetMeta: { previousSessionId: 'old' } };
  const hidden = { ...reset, hidden: true };
  const trace = { turnId: 'reset', totalCount: 1 };
  const result = context.attachCompletedExecutionTraces([reset, hidden], [trace]);
  assert.equal(result[1]._traceAnchorMessage, reset);
  assert.equal(result[2], hidden);
});

test('dispatch ownership distinguishes automatic processing, closure and human decisions', () => {
  for (const [fields, label, kind = 'system'] of [
    [{ verificationStatus: 'verifying' }, '系统自动验收中 · 无需介入'],
    [{ verificationStatus: 'rejected' }, '已打回自动返工 · 无需介入'],
    [{ supersededByWorkOrderId: 'replacement' }, '已由新单接管 · 无需介入'],
    [{ status: 'running' }, '系统自动推进中'],
    [{ status: 'queued' }, '系统自动推进中'],
    [{ verificationStatus: 'verified' }, '系统已验收闭环'],
    [{ humanResolvedAt: '2026-12-12T00:00:00Z' }, '已归档'],
    [{ status: 'failed', verificationStatus: 'pending_delivery' }, '待系统自动验收接管'],
    [{ status: 'blocked', verificationStatus: '' }, '待系统自动验收接管'],
    [{ status: 'failed' }, '待系统自动验收接管'],
    [{ status: 'blocked' }, '待系统自动验收接管'],
    [{ verificationStatus: 'escalated' }, '需你介入 · 已入待你拍板', 'human'],
    [{ pendingHumanApproval: true }, '需你介入 · 已入待你拍板', 'human'],
  ]) {
    for (const [meta, live] of [[fields, null], [{}, fields], [{ summary: fields }, null]]) {
      const actual = ownership(meta, live);
      assert.equal(actual?.label, label, JSON.stringify({ meta, live }));
      assert.equal(actual.kind, kind);
    }
  }
});

test('closed/replaced work overrides stale escalation, and explicit human decisions override automatic statuses', () => {
  for (const automatic of [
    { status: 'running' }, { status: 'queued' }, { status: 'failed' }, { status: 'blocked' },
    { verificationStatus: 'verifying' }, { verificationStatus: 'rejected' }, { verificationStatus: 'verified' },
  ]) {
    const human = { ...automatic, pendingHumanApproval: true };
    assert.equal(ownership(human).kind, 'human');
    assert.equal(ownership({ ...human, supersededByWorkOrderId: 'new' }).label, '已由新单接管 · 无需介入');
    assert.equal(ownership({ ...human, humanResolvedAt: 'resolved' }).label, '已归档');
  }
  const escalation = { verificationStatus: 'escalated', pendingHumanApproval: true, supersededByWorkOrderId: 'new' };
  assert.equal(ownership(escalation).kind, 'system');
  assert.equal(ownership({ ...escalation, humanResolvedAt: 'resolved' }).label, '已归档');
  assert.equal(ownership({ status: 'running', verificationStatus: 'verified' }).label, '系统已验收闭环');
});

test('live dispatch fields take precedence, including explicit clears, with top-level and summary metadata fallbacks', () => {
  const stale = { status: 'failed', verificationStatus: 'escalated', pendingHumanApproval: true,
    humanResolvedAt: 'old', supersededByWorkOrderId: 'old' };
  const live = { status: 'running', verificationStatus: '', pendingHumanApproval: false,
    humanResolvedAt: null, supersededByWorkOrderId: '' };
  assert.equal(ownership(stale, live).label, '系统自动推进中');
  assert.equal(ownership({ summary: stale }, live).label, '系统自动推进中');
  assert.equal(ownership({ summary: { verificationStatus: 'verifying' } }, { status: 'failed' }).label,
    '系统自动验收中 · 无需介入');
  assert.equal(ownership({ verificationStatus: 'verified', summary: { verificationStatus: 'escalated' } }).label,
    '系统已验收闭环');
  for (const meta of [{}, { status: 'completed' }, { status: 'failed', verificationStatus: 'unknown' },
    { pendingHumanApproval: 'true' }]) assert.equal(ownership(meta), null, 'do not invent unconfirmed handling state');
});

test('legacy snapshots keep a bounded window without promoting notification totals', () => {
  const context = traceFixture();
  const restored = context.restoreExecutionTrace({ tools: [] }, { tools: Array.from({ length: 95 }, (_, i) => String(i)) });
  assert.equal(restored.tools.length, 80);
  assert.equal(restored.tools[0].label, '15');
  assert.equal(restored.tools[0].at, null);
  assert.equal(context.executionTraceTitle(restored), '执行轨迹（调用总数未知）');
  assert.equal(context.appendExecutionStep(restored, 'Waiting', { totalCount: 101 }).tools.length, 80);
});

test('authoritative inbox bucket overrides stale dispatch escalation and closure metadata', () => {
  const stale = { status: 'failed', verificationStatus: 'escalated', verificationAttempts: 1,
    pendingHumanApproval: true };
  for (const [fields, label, kind] of [
    [{ bucket: 'needs_decision' }, '需你介入 · 已入待你拍板', 'human'],
    [{ bucket: 'completed_digest' }, '已归档', 'system'],
    [{ bucket: 'completed_digest', autoArchivedReason: 'superseded' }, '已由新单接管 · 无需介入', 'system'],
    [{ bucket: 'completed_digest', humanResolvedAt: 'resolved' }, '已归档', 'system'],
    [{ bucket: 'in_flight', status: 'running' }, '系统自动推进中', 'system'],
  ]) {
    const order = { ...stale, ...fields };
    for (const [meta, live] of [[order, null], [{ summary: order }, null], [stale, order]]) {
      const actual = ownership(meta, live);
      assert.equal(actual?.label, label);
      assert.equal(actual.kind, kind);
    }
  }
  assert.equal(ownership({ ...stale, bucket: 'completed_digest', humanResolvedAt: 'stale' },
    { bucket: 'needs_decision' }).kind, 'human');
});

test('reconnect merges by call ordinal and cannot roll back an outcome or resurrect an evicted row', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  const row = (ordinal, revision = ordinal, status = 'running') => ({ ordinal, revision, status, label: 'read' });
  let stream = context.restoreExecutionTrace({ tools: [] }, {
    traceRevision: 100, totalCount: 100, tools: Array.from({ length: 80 }, (_, i) => row(i + 21)),
  });
  const settled = { traceRevision: 102, totalCount: 101, step: row(101, 102, 'failed') };
  stream = context.appendExecutionStep(stream, 'analysis', settled);
  stream = context.appendExecutionStep(stream, 'analysis replay', settled);
  stream = context.restoreExecutionTrace(stream, {
    traceRevision: 101, totalCount: 101, tools: [row(21), row(100), row(101)],
  });
  assert.equal(stream.tools.length, 80);
  assert.equal(stream.tools[0].ordinal, 22);
  assert.equal(stream.tools.at(-1).ordinal, 101);
  assert.equal(stream.tools.at(-1).status, 'failed');
  assert.equal(stream.totalCount, 101);
});

function traceFixture() {
  const context = vm.createContext({ window: {} });
  vm.runInContext(`${timeline}\n${helpers}`, context);
  return context;
}

test('steered trace fragments offset tool ordinals without rekeying the live prose', () => {
  const context = traceFixture();
  const step = (label) => ({ ordinal: 1, revision: 1, label, status: 'success' });
  const live = { turnId: 'live', textEpoch: 1, textAfter: 1, text: 'Final',
    textParts: [{ textEpoch: 0, after: 0, text: 'Checking' }], tools: [step('Read')], totalCount: 1 };
  const timeline = context.window.LiveStreamTimeline;
  const previous = { turnId: 'steered', tools: [step('Search')], totalCount: 1 };
  const merged = context.combineExecutionTraces([previous, live], live.turnId);
  const sequence = timeline.parts(merged, { completed: true, finalText: 'Final' });
  assert.deepEqual(Array.from(sequence, (part) => part.text || part.rows[0].ordinal), [1, 'Checking', 2, 'Final']);
  assert.deepEqual(Array.from(sequence.filter((part) => part.type === 'text'), (part) => part.key),
    Array.from(timeline.parts(live).filter((part) => part.type === 'text'), (part) => part.key));
});

test('execution timestamps use local HH:MM:SS, accept epoch/ISO and reject invalid values', () => {
  const context = traceFixture();
  const at = new Date(2026, 11, 12, 3, 4, 5).getTime();
  assert.equal(context.formatExecutionStepTime(at), '03:04:05');
  assert.equal(context.formatExecutionStepTime(new Date(at).toISOString()), '03:04:05');
  for (const invalid of [undefined, null, '', 'invalid', NaN, Infinity, 9e15, {}, true]) {
    assert.equal(context.executionStepAt(invalid), null);
    assert.equal(context.formatExecutionStepTime(invalid), '--:--:--');
  }
  assert.equal(context.executionStepAt(0), 0);
});

test('live status notifications do not create or timestamp trace rows', () => {
  const context = traceFixture();
  const stream = context.appendExecutionStep({ tools: [] }, 'New', {
    at: 1234, traceRevision: 0, totalCount: 0,
  });
  assert.equal(stream.tools.length, 0);
  assert.equal(stream.totalCount, 0);
});

test('legacy reconnect replaces the snapshot without guessing matching labels or copying timestamps', () => {
  const context = traceFixture();
  const previous = { tools: [{ label: 'B', at: 2000 }, { label: 'B', at: 3000 }], totalCount: 3 };
  const restored = context.restoreExecutionTrace(previous, { tools: ['B', 'B'], totalCount: 30 });
  assert.deepEqual(Array.from(restored.tools, (step) => step.at), [null, null]);
  assert.equal(restored.tools.length, 2);
  assert.equal(context.executionTraceTitle(restored), '执行轨迹（调用总数未知）');
});

test('stream snapshots survive reload, retain old strings and isolate member/session/turn with bounded storage', () => {
  const storage = new Map();
  const state = { member: { memberId: 'owner' }, activeSessionId: 'session', sessionStreams: new Map() };
  const warnings = [];
  const context = vm.createContext({ state, console: { warn: (...args) => warnings.push(args) },
    localStorage: { getItem: (key) => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) },
    computeMessagesRenderSignature: JSON.stringify,
  });
  vm.runInContext(helpers, context);
  vm.runInContext(app.slice(app.indexOf('  function applyActiveStreamSnapshot('),
    app.indexOf('  let liveTurnTimerInterval')), context);
  vm.runInContext(app.slice(app.indexOf('  function upsertSessionStream('),
    app.indexOf('  const SESSION_READ_STORAGE_KEY')), context);
  const original = { ordinal: 1, revision: 1, label: 'Recorded', at: 1234, status: 'running' };
  context.upsertSessionStream('session', (s) => ({ ...s, turnId: 'turn',
    ...context.appendExecutionStep(s, 'Recorded', { traceRevision: 1, totalCount: 1, step: original }) }), 'turn');
  state.sessionStreams.clear();
  context.upsertSessionStream('session', (s) => ({ ...s, turnId: 'turn',
    ...context.restoreExecutionTrace(s, { traceRevision: 2, totalCount: 1,
      tools: [{ ...original, revision: 2, status: 'success', durationMs: 15 }] }) }), 'turn');
  assert.deepEqual(Array.from(state.streamingTools, (step) => step.at), [1234]);
  assert.equal(state.streamingToolTotalCount, 1);
  assert.equal(state.streamingTools[0].label, 'Recorded');
  assert.equal(state.streamingTools[0].durationMs, 15);
  context.upsertSessionStream('legacy', () => ({ turnId: 'old', tools: ['Old'] }));
  const legacy = state.sessionStreams.get('legacy');
  context.upsertSessionStream('legacy', (s) => ({ ...s,
    ...context.restoreExecutionTrace(s, { tools: ['Old'] }) }), 'old');
  assert.equal(state.sessionStreams.get('legacy'), legacy, 'unchanged legacy snapshots retain stream identity');
  assert.equal(context.restoreExecutionTraceSnapshot('session', 'other'), null);
  assert.equal(context.restoreExecutionTraceSnapshot('other', 'turn'), null);
  state.member.memberId = 'viewer';
  assert.equal(context.restoreExecutionTraceSnapshot('session', 'turn'), null);
  state.member.memberId = 'owner';
  context.upsertSessionStream('session', (s) => ({ ...s, turnId: 'next' }), 'next');
  assert.equal(state.streamingToolTotalCount, 0);
  storage.set(context.executionTraceStorageKey(), JSON.stringify([['legacy', { turnId: 'old', tools: ['Old'] }]]));
  assert.equal(context.restoreExecutionTraceSnapshot('legacy', 'old').tools[0].at, null);
  for (let i = 0; i < 85; i++) context.persistExecutionTraceSnapshot(String(i), {
    turnId: 'turn', tools: [{ label: 'Recorded', at: i }], totalCount: 1,
  });
  assert.equal(JSON.parse(storage.get(context.executionTraceStorageKey())).length, 80);
  context.persistExecutionTraceSnapshot('84', null);
  assert.equal(context.restoreExecutionTraceSnapshot('84', 'turn'), null);
  storage.set(context.executionTraceStorageKey(), 'invalid json');
  assert.equal(context.restoreExecutionTraceSnapshot('session', 'turn'), null);
  assert.equal(warnings.length, 1, 'storage failures are surfaced');
});

test('completed trace retention is bounded, session-scoped, opt-in and copies observed history', () => {
  const state = { activeSessionId: 'active', sessionStreams: new Map(), completedExecutionTraces: new Map(),
    retiredTraceTurns: new Set() };
  let applied = 0;
  const context = vm.createContext({ state, localStorage: { getItem() { return null; }, setItem() {} },
    applyActiveStreamSnapshot() { applied++; } });
  vm.runInContext(helpers, context);
  vm.runInContext(app.slice(app.indexOf('  function retireTraceTurn('),
    app.indexOf('  function handleHubEvent(')), context);
  const stream = { turnId: 'same-turn', tools: ['First', 'Last'], totalCount: 100 };
  for (const sessionId of ['active', 'background']) {
    state.sessionStreams.set(sessionId, stream);
    context.clearSessionStream(sessionId, { preserveTrace: true });
    const trace = state.completedExecutionTraces.get(JSON.stringify([sessionId, stream.turnId]));
    assert.equal(trace.totalCount, 100);
    assert.deepEqual(Array.from(trace.tools), stream.tools);
    assert.notEqual(trace.tools, stream.tools);
  }
  assert.equal(state.completedExecutionTraces.size, 2);
  state.sessionStreams.set('disconnected', { turnId: 'late', traceRevision: 1, totalCount: 1,
    tools: [{ ordinal: 1, revision: 1, status: 'running', label: 'read' }] });
  context.clearSessionStream('disconnected', { preserveTrace: true, expectedTurnId: 'late' });
  const key = JSON.stringify(['disconnected', 'late']);
  assert.equal(state.completedExecutionTraces.get(key).tools[0].status, 'unknown');
  assert.ok(state.retiredTraceTurns.has(key));
  assert.equal(applied, 1);
  state.sessionStreams.set('discarded', stream);
  context.clearSessionStream('discarded');
  context.clearSessionStream('missing', { preserveTrace: true });
  assert.equal(state.completedExecutionTraces.size, 3);
  for (let i = 0; i < 85; i++) {
    state.sessionStreams.set('active', { ...stream, turnId: String(i) });
    context.clearSessionStream('active', { preserveTrace: true });
  }
  assert.equal(state.completedExecutionTraces.size, 80);
  assert.equal(state.completedExecutionTraces.values().next().value.turnId, '5');
});

function versionFixture() {
  const listeners = {};
  const nodes = Object.fromEntries(['banner', 'refresh', 'dismiss'].map((key) => [key, {
    hidden: true, events: {}, classList: {
      add() { nodes[key].hidden = true; }, remove() { nodes[key].hidden = false; },
    }, addEventListener(name, callback) { this.events[name] = callback; },
  }]));
  let now = 0, remote = 'current', requests = 0, interval, replaced, pending;
  const doc = (version) => ({
    querySelector: () => version ? { getAttribute: () => '/app.js?v=' + version } : null,
  });
  const document = { ...doc('current'), visibilityState: 'visible',
    getElementById: (id) => nodes[id.split('-').at(-1)],
    addEventListener: (name, callback) => { listeners[name] = callback; },
  };
  const context = vm.createContext({
    document, URL, AbortSignal,
    window: { location: { origin: 'https://hub.example.test', href: 'https://hub.example.test/embed?site=alpha#chat',
      replace: (url) => { replaced = url; } } },
    Date: { now: () => now },
    DOMParser: class { parseFromString(text) { return doc(text); } },
    setInterval(callback, ms) { interval = { callback, ms }; },
    fetch: async (url, options) => {
      requests++;
      assert.equal(url, '/');
      assert.equal(options.cache, 'no-store');
      if (remote === 'error') throw new TypeError('offline');
      if (pending) await pending;
      return { ok: remote !== 'http-error', text: async () => remote };
    },
  });
  vm.runInContext(helpers, context);
  context.startFrontendVersionChecks();
  return { nodes, document, listeners, interval,
    advance(ms = 120000) { now += ms; },
    remote(value) { remote = value; }, pending(value) { pending = value; },
    get requests() { return requests; }, get replaced() { return replaced; },
  };
}

test('deployment checks debounce foreground/interval requests, dismiss per version and refresh without cached navigation', async () => {
  const f = versionFixture();
  assert.equal(f.interval.ms, 120000);
  await f.listeners.visibilitychange();
  assert.equal(f.nodes.banner.hidden, true);
  f.remote('new');
  await f.interval.callback();
  assert.equal(f.requests, 1, 'debounced');
  f.advance();
  await f.interval.callback();
  assert.equal(f.nodes.banner.hidden, false);
  f.nodes.dismiss.events.click();
  f.advance();
  await f.interval.callback();
  assert.equal(f.nodes.banner.hidden, true, 'same dismissed fingerprint stays quiet');
  f.remote('newer');
  f.advance();
  await f.listeners.visibilitychange();
  assert.equal(f.nodes.banner.hidden, false);
  f.nodes.refresh.events.click();
  const target = new URL(f.replaced);
  assert.ok(target.searchParams.has('_hub_refresh'));
  assert.equal(target.searchParams.get('site'), 'alpha');
  assert.equal(target.pathname, '/embed');
  assert.equal(target.hash, '#chat');
});

test('deployment discovery is silent for hidden pages, offline errors, failed responses and missing app fingerprints', async () => {
  const f = versionFixture();
  f.document.visibilityState = 'hidden';
  await f.listeners.visibilitychange();
  assert.equal(f.requests, 0);
  f.document.visibilityState = 'visible';
  for (const remote of ['error', 'http-error', '']) {
    f.remote(remote);
    f.advance();
    await f.interval.callback();
    assert.equal(f.nodes.banner.hidden, true);
  }
  f.remote('new');
  let resolve;
  f.pending(new Promise((done) => { resolve = done; }));
  f.advance();
  const request = f.interval.callback();
  f.advance();
  await f.listeners.visibilitychange();
  assert.equal(f.requests, 4, 'only one request in flight');
  resolve();
  await request;
  assert.equal(f.nodes.banner.hidden, false, 'recovers after errors');
});

test('completed execution traces attach to owning turn and skip unanchored orphans instead of duplicating under live stream', () => {
  const context = vm.createContext({});
  vm.runInContext(helpers, context);
  const messages = [
    { role: 'user', turnId: 'turn-1', content: 'First prompt' },
    { role: 'assistant', turnId: 'turn-1', content: 'First reply' },
    { role: 'user', turnId: 'turn-2', content: 'Second prompt' },
    { _liveTurnAnchor: { stream: { turnId: 'turn-2' } } },
  ];
  const traces = [
    { sessionId: 's1', turnId: 'turn-1', tools: ['A', 'B'], totalCount: 2 },
    { sessionId: 's1', turnId: 'orphan-turn', tools: ['X', 'Y'], totalCount: 24 },
  ];
  const attached = context.attachCompletedExecutionTraces(messages, traces);
  assert.equal(attached.length, 5, 'orphan completed trace must not append below active live stream');
  assert.equal(attached[2]._completedExecutionTrace.turnId, 'turn-1');
  assert.equal(attached[4]._liveTurnAnchor.stream.turnId, 'turn-2');
});

test('completed execution traces never attach to hidden, stripped-system, empty-assistant, or filtered turns while keeping visible replies', () => {
  const stripStart = app.indexOf('  const SYSTEM_INJECTION_BLOCK_RE');
  const stripEnd = app.indexOf('  function normalizeUserTextForMatch(');
  const context = vm.createContext({});
  vm.runInContext(app.slice(stripStart, stripEnd), context);
  vm.runInContext(helpers, context);

  const messages = [
    // Hidden internal followup wake + empty silent assistant with persisted toolCallCount
    { role: 'system', turnId: 'turn-hidden', hidden: true, content: '重点工单跟进唤醒' },
    { role: 'assistant', turnId: 'turn-hidden', content: '   ', attachments: [], toolCallCount: 6 },
    // Pure system-injection user message (stripped to empty by stripSystemInjections) + empty assistant
    { role: 'user', turnId: 'turn-injected', content: '<system-reminder>internal auto wake</system-reminder>' },
    { role: 'assistant', turnId: 'turn-injected', content: '', attachments: [], toolCallCount: 4 },
    // Visible user prompt whose assistant turn completed silently (empty content, no attachments)
    { role: 'user', turnId: 'turn-silent-reply', content: '后台巡检' },
    { role: 'assistant', turnId: 'turn-silent-reply', content: '', attachments: [], toolCallCount: 5 },
    // Normal visible assistant reply with persisted toolCallCount
    { role: 'user', turnId: 'turn-visible', content: '查一下状态' },
    { role: 'assistant', turnId: 'turn-visible', content: '一切正常。', toolCallCount: 3 },
    // Attachment-only visible assistant reply with persisted toolCallCount
    { role: 'user', turnId: 'turn-att', content: '给我截图' },
    { role: 'assistant', turnId: 'turn-att', content: '', attachments: [{ name: 'shot.png', url: '/shot.png' }], toolCallCount: 2 },
    // Filtered-out system message (caller marks invisible via isVisibleAnchor)
    { role: 'system', turnId: 'turn-filtered', content: 'noise', dispatchMeta: { workOrderId: 'wo_noise' } },
  ];
  const traces = [
    { sessionId: 's1', turnId: 'turn-hidden', tools: ['a'], totalCount: 6 },
    { sessionId: 's1', turnId: 'turn-injected', tools: ['b'], totalCount: 4 },
    { sessionId: 's1', turnId: 'turn-silent-reply', tools: ['c'], totalCount: 5 },
    { sessionId: 's1', turnId: 'turn-filtered', tools: ['d'], totalCount: 2 },
  ];

  const attached = context.attachCompletedExecutionTraces(messages, traces, {
    isVisibleAnchor: (msg) => msg.turnId !== 'turn-filtered',
  });
  const attachedTurnIds = attached
    .filter((entry) => entry && entry._completedExecutionTrace)
    .map((entry) => entry._completedExecutionTrace.turnId);
  assert.deepEqual(attachedTurnIds, ['turn-visible', 'turn-att']);

  const visibleIdx = attached.findIndex((entry) => entry.role === 'assistant' && entry.turnId === 'turn-visible');
  assert.equal(attached[visibleIdx + 1]._completedExecutionTrace.turnId, 'turn-visible');
  assert.equal(attached[visibleIdx + 1]._completedExecutionTrace.totalCount, 3);
  assert.equal(attached[visibleIdx + 1]._traceAnchorMessage, messages[7]);

  const attIdx = attached.findIndex((entry) => entry.role === 'assistant' && entry.turnId === 'turn-att');
  assert.equal(attached[attIdx + 1]._completedExecutionTrace.turnId, 'turn-att');
  assert.equal(attached[attIdx + 1]._completedExecutionTrace.totalCount, 2);
  assert.equal(attached[attIdx + 1]._traceAnchorMessage, messages[9]);
});

test('mergeIdentifiedTrace preserves known step timestamps across restore and late updates without borrowing (#128)', () => {
  const context = traceFixture();
  const t1 = 1765780001000;
  const t2 = 1765780005000;
  const initial = {
    traceRevision: 2,
    totalCount: 2,
    tools: [
      { ordinal: 1, revision: 1, label: 'read', at: t1, status: 'running' },
      { ordinal: 2, revision: 2, label: 'read', at: null, status: 'running' },
    ],
  };
  const merged = context.restoreExecutionTrace(initial, {
    traceRevision: 4,
    totalCount: 3,
    tools: [
      { ordinal: 1, revision: 3, label: 'read', at: null, status: 'success', durationMs: 25 },
      { ordinal: 2, revision: 3, label: 'read', at: null, status: 'success' },
      { ordinal: 3, revision: 4, label: 'grep', at: t2, status: 'running' },
    ],
  });
  assert.deepEqual(Array.from(merged.tools, (s) => s.at), [t1, null, t2]);
  assert.equal(merged.tools[0].status, 'success');
  assert.equal(merged.tools[0].durationMs, 25);

  const backfilled = context.mergeIdentifiedTrace(merged, { traceRevision: 4, totalCount: 3 }, [
    { ordinal: 2, revision: 1, label: 'read', at: t1 + 500, status: 'running' },
  ]);
  assert.equal(backfilled.tools[1].at, t1 + 500);
  assert.equal(backfilled.tools[1].status, 'success', 'late revision does not downgrade settled status');
});

test('persistExecutionTraceSnapshot persists authoritative traceStartedAt even before first tool step (#79)', () => {
  const storage = new Map();
  const state = { member: { memberId: 'owner' }, activeSessionId: 's1', sessionStreams: new Map() };
  const context = vm.createContext({
    state,
    localStorage: { getItem: (k) => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    computeMessagesRenderSignature: JSON.stringify,
  });
  vm.runInContext(helpers, context);
  vm.runInContext(app.slice(app.indexOf('  function applyActiveStreamSnapshot('),
    app.indexOf('  let liveTurnTimerInterval')), context);
  vm.runInContext(app.slice(app.indexOf('  function upsertSessionStream('),
    app.indexOf('  const SESSION_READ_STORAGE_KEY')), context);

  const hostStart = 1765780000000;
  context.upsertSessionStream('s1', (s) => ({ ...s, turnId: 'turn-79', text: 'working' }), 'turn-79');
  context.upsertSessionStream('s1', (s) => ({ ...s, turnId: 'turn-79', traceStartedAt: hostStart, startedAt: hostStart }), 'turn-79');
  assert.equal(state.sessionStreams.get('s1').startedAt, hostStart);
  const restored = context.restoreExecutionTraceSnapshot('s1', 'turn-79');
  assert.equal(restored?.traceStartedAt, hostStart);
});

test('renderMessages guards hidden messages, empty assistant rows, and orphan completed execution traces', () => {
  const renderStart = app.indexOf('  function renderMessages(');
  const renderEnd = app.search(/\r?\n  \}\r?\n(?=\s*(?:\/\/|function ))/m) > renderStart
    ? app.indexOf('  }', app.indexOf('ensureLiveTurnTimerTicker();', renderStart + 1000))
    : app.indexOf('\n  }', app.indexOf('reconcileMessageRows(els.messages, output);', renderStart + 1000));
  assert.ok(renderStart > 0 && renderEnd > renderStart);
  const renderBody = app.slice(renderStart, renderEnd);
  assert.match(renderBody, /if \(m\.hidden === true\) continue;/);
  assert.match(renderBody, /\} else \{[\s\S]*?!hasAssistantText && !hasAtt[\s\S]*?continue;/);
  assert.match(renderBody, /_traceAnchorMessage[\s\S]*?renderedAnchors/);
});

test('turn.done suppresses completed trace retention for silent empty replies', () => {
  assert.match(app, /hasSilentEmptyReply[\s\S]*?env\.payload\.length === 0/);
});

test('Copilot Fleet composer toggle defaults OFF per session, disables in readonly, and recognizes /fleet prompts', () => {
  const menusSrc = fs.readFileSync(new URL('../../web/composer-menus.js', import.meta.url), 'utf8');
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(menusSrc, ctx);
  const { isFleetSlashPrompt, createCopilotFleetSection } = ctx.window.HubComposerMenus;

  assert.equal(isFleetSlashPrompt('/fleet build A and B'), true);
  assert.equal(isFleetSlashPrompt('  /FLEET\nparallelize'), true);
  assert.equal(isFleetSlashPrompt('/fleet'), true);
  assert.equal(isFleetSlashPrompt('/team split backend and frontend'), true);
  assert.equal(isFleetSlashPrompt('/TEAM'), true);
  assert.equal(isFleetSlashPrompt('/fleetx not fleet'), false);
  assert.equal(isFleetSlashPrompt('/teams not team'), false);
  assert.equal(isFleetSlashPrompt('normal prompt'), false);

  const mkEl = () => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    return {
      disabled: false,
      dataset: {},
      classList: {
        toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      click: () => listeners.get('click')?.({ stopPropagation() {} }),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k),
      removeAttribute: (k) => attrs.delete(k),
    };
  };
  const group = mkEl();
  const toggle = mkEl();
  const button = mkEl();
  const chip = mkEl();
  const s1 = { sessionId: 's1' };
  const s2 = { sessionId: 's2' };
  let current = s1;
  let changeCount = 0;
  const fleet = createCopilotFleetSection({
    group, toggle, button, chip,
    getActiveSession: () => current,
    onChange: () => { changeCount += 1; },
  });

  assert.equal(fleet.isEnabled(s1), false);
  assert.equal(fleet.render(s1, { available: true, executionMode: 'autopilot' }), false);
  assert.equal(group.classList.contains('hidden'), false);
  assert.equal(chip.classList.contains('hidden'), true);
  assert.equal(toggle.getAttribute('aria-checked'), 'false');
  assert.equal(toggle.getAttribute('aria-disabled'), 'false');
  assert.equal(button.dataset.fleet, undefined);
  assert.equal(fleet.shouldUseFleet(s1, { available: true, executionMode: 'autopilot', prompt: '/fleet do both' }), true);
  assert.equal(fleet.shouldUseFleet(s1, { available: true, executionMode: 'autopilot', prompt: 'normal' }), false);

  fleet.setEnabled(s1, true);
  assert.equal(fleet.render(s1, { available: true, executionMode: 'autopilot' }), true);
  assert.equal(toggle.getAttribute('aria-checked'), 'true');
  assert.equal(button.dataset.fleet, 'on');
  assert.equal(chip.classList.contains('hidden'), false);
  assert.equal(fleet.shouldUseFleet(s1, { available: true, executionMode: 'autopilot', prompt: 'normal' }), true);
  assert.equal(fleet.isEnabled(s2), false);

  assert.equal(fleet.render(s1, { available: true, executionMode: 'readonly' }), false);
  assert.equal(toggle.getAttribute('aria-disabled'), 'true');
  assert.equal(button.dataset.fleet, undefined);
  assert.equal(chip.classList.contains('hidden'), true);
  assert.equal(fleet.shouldUseFleet(s1, { available: true, executionMode: 'readonly', prompt: '/fleet do both' }), false);

  assert.equal(fleet.render(s1, { available: false, executionMode: 'autopilot' }), false);
  assert.equal(group.classList.contains('hidden'), true);
  assert.equal(button.dataset.fleet, undefined);
  assert.equal(chip.classList.contains('hidden'), true);
  assert.equal(fleet.shouldUseFleet(s1, { available: false, executionMode: 'autopilot', prompt: '/fleet do both' }), false);

  // Clicking the visible composer chip disables Fleet for the active session
  assert.equal(fleet.render(s1, { available: true, executionMode: 'autopilot' }), true);
  assert.equal(chip.classList.contains('hidden'), false);
  chip.click();
  assert.equal(fleet.isEnabled(s1), false);
  assert.equal(changeCount, 1);
  assert.equal(fleet.render(s1, { available: true, executionMode: 'autopilot' }), false);

  // DSH adapter renders Agent Team copy while Copilot CLI keeps Fleet copy.
  const headingEl = { textContent: '' };
  const titleEl = { textContent: '' };
  const descEl = { textContent: '' };
  const chipLabelEl = { textContent: '' };
  const dshGroup = { ...mkEl(), querySelector: (sel) => (sel === '#composer-fleet-heading' ? headingEl : null) };
  const dshToggle = { ...mkEl(), querySelector: (sel) => (sel === 'strong' ? titleEl : sel === 'small' ? descEl : null) };
  const dshChip = { ...mkEl(), querySelector: (sel) => (sel === 'span' ? chipLabelEl : null) };
  let activeAdapter = 'dsh';
  const dualFleet = createCopilotFleetSection({
    group: dshGroup, toggle: dshToggle, button: mkEl(), chip: dshChip,
    getActiveSession: () => s1,
    getAdapterType: () => activeAdapter,
    isAvailable: () => true,
  });
  dualFleet.render(s1, { available: true, executionMode: 'autopilot' });
  assert.equal(headingEl.textContent, '并行编排（DSH）');
  assert.equal(titleEl.textContent, 'Agent Team 模式');
  assert.equal(chipLabelEl.textContent, 'Agent Team');
  assert.equal(dshChip.getAttribute('aria-label'), '关闭 Agent Team 模式');
  assert.deepEqual({ ...dualFleet.payloadFor(s1, 'autopilot', '/team do parallel work') }, { fleetMode: true });

  activeAdapter = 'copilot-cli';
  dualFleet.render(s1, { available: true, executionMode: 'autopilot' });
  assert.equal(headingEl.textContent, '并行编排（Copilot）');
  assert.equal(titleEl.textContent, 'Fleet 并行模式');
  assert.equal(chipLabelEl.textContent, 'Fleet 并行');
  assert.equal(chip.classList.contains('hidden'), true);

  // HTML + CSS + app.js wiring
  const indexHtml = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const cloudCss = fs.readFileSync(new URL('../../web/cloud-agent-ui.css', import.meta.url), 'utf8');
  assert.match(indexHtml, /id="composer-fleet-chip"[^>]*class="composer-fleet-chip hidden"/);
  assert.match(cloudCss, /\.composer-fleet-chip\s*\{/);
  assert.match(app, /chip:\s*document\.getElementById\('composer-fleet-chip'\)/);

  // Draft toggle migrates to newly created session and clears __draft__
  current = null;
  fleet.setEnabled(null, true);
  assert.equal(fleet.isEnabled(null), true);
  const sNew = { sessionId: 's-new' };
  assert.equal(fleet.adoptDraft(sNew), true);
  assert.equal(fleet.isEnabled(sNew), true);
  assert.equal(fleet.isEnabled(null), false);
});

test('PWA background transition pauses live turn timer/animations, virtualizes historical rows, and aligns dark manifest colors', () => {
  const indexHtml = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const css = [...indexHtml.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
    .map((m) => fs.readFileSync(new URL(`../../web/${m[1]}`, import.meta.url), 'utf8'))
    .join('\n');
  const manifest = JSON.parse(fs.readFileSync(new URL('../../web/manifest.webmanifest', import.meta.url), 'utf8'));

  assert.equal(manifest.background_color, '#141517');
  assert.equal(manifest.theme_color, '#141517');
  assert.match(app, /row\.dataset\.liveSingleStream\s*=\s*'1'/);
  assert.match(app, /row\.dataset\.liveRoomStreamTurnId\s*=/);
  assert.match(css, /\.msg-row:not\(\[data-live-single-stream\]\):not\(\[data-live-room-stream-turn-id\]\):not\(\.has-open-menu\)\s*\{[^}]*contain:\s*layout style/s);
  assert.match(css, /html\.page-hidden\s+\*[\s\S]*?animation-play-state:\s*paused\s*!important/);

  assert.match(app, /tech:\s*'#141517'/);
  assert.match(app, /function ensureLiveTurnTimerTicker\(\)\s*\{\s*if \(document\.visibilityState === 'hidden'\) return;/);

  const visStart = app.indexOf("document.addEventListener('visibilitychange', () => {");
  assert.ok(visStart > 0);
  const visBlock = app.slice(visStart, visStart + 650);
  assert.match(visBlock, /document\.documentElement\.classList\.toggle\('page-hidden',\s*hidden\)/);
  assert.match(visBlock, /clearInterval\(liveTurnTimerInterval\)/);
  assert.match(visBlock, /ensureLiveTurnTimerTicker\(\)/);
});

export async function verifyFavoritesUi(evaluate, viewport, { activate, capture }) {
  await evaluate(`(async () => {
    const { state, refreshSessionsStatus, setSuperMasterTestHooks } = layoutFixture;
    const savedState = { ...state };
    const hosts = [
      { hostId: 'fixture-West', online: true, adapterType: 'dsh',
        machine: 'SyntheticBuildMachineWithSharedPrefix-West',
        displayName: 'SyntheticAgentWithSharedPrefix-West',
        workspaceTree: [{ workspaceId: 'demo', title: 'Synthetic Workspace', path: '/synthetic/demo',
          sessions: [{ sessionId: 'shared-native', title: 'Same session title', busy: true }] }] },
      { hostId: 'fixture-East', online: true, adapterType: 'copilot-cli',
        machine: 'SyntheticBuildMachineWithSharedPrefix-East',
        displayName: 'SyntheticAgentWithSharedPrefix-East',
        workspaceTree: [{ workspaceId: 'demo', title: 'Synthetic Workspace', path: '/synthetic/demo',
          sessions: [{ sessionId: 'shared-native', title: 'Same session title', busy: false }] }] },
      { hostId: 'fixture-WestPeer', online: true, adapterType: 'copilot-cli',
        machine: 'SyntheticBuildMachineWithSharedPrefix-West',
        displayName: 'SyntheticAgentWithSharedPrefix-Peer',
        workspaceTree: [{ workspaceId: 'demo', title: 'Synthetic Workspace', path: '/synthetic/demo',
          sessions: [{ sessionId: 'shared-native', title: 'Same session title', busy: false }] }] },
    ];
    const sessions = hosts.map((host, index) => ({
      sessionId: index === 2 ? 'synthetic-peer' : 'synthetic-' + index, hostId: host.hostId, workspaceId: 'demo',
      dshSessionId: 'shared-native', title: 'Same session title', updatedAt: new Date().toISOString(),
    }));
    const item = (session, index) => ({
      ...session, key: JSON.stringify([session.sessionId]),
      machine: hosts[index].machine, agent: hosts[index].displayName, workspaceTitle: 'Synthetic Workspace',
      workspacePath: '/synthetic/demo', busy: !index, online: true,
    });
    const west = item(sessions[0], 0);
    const east = item(sessions[1], 1);
    const westPeer = item(sessions[2], 2);
    const extras = Array.from({ length: 6 }, (_, index) => ({
      ...sessions[1], sessionId: 'extra-' + index, dshSessionId: '', title: 'Saved fixture ' + index,
    }));
    sessions.push(...extras);
    let revision = 1;
    let items = [east, westPeer, ...extras.map((session) => item(session, 1))];
    const fixture = window.favoritesProbe = { opened: [], writes: [], fail: false, deletedIds: new Set() };
    const snapshot = (filtered = true) => ({ memberId: state.member.memberId, revision,
      items: structuredClone(items.filter((entry) => !filtered
        || ((!fixture.hideWest || entry.key !== west.key) && !fixture.deletedIds.has(entry.sessionId)))
        .map((entry) => fixture.awaitingBinding && entry.dshSessionId ? { ...entry, sessionId: '' } : entry)) });
    const restore = setSuperMasterTestHooks({
      selectSession: async (id, opts) => { fixture.opened.push({ id, opts }); },
      api: async (route, options) => {
        if (route === '/api/sessions' && !options) {
          if (fixture.delayList) {
            const delayList = fixture.delayList;
            fixture.delayList = null;
            await delayList.promise;
          }
          if (fixture.denySessionList) throw Object.assign(new Error('Unauthorized'), { status: 401 });
          const visibleSessions = sessions.filter((session) => !fixture.deletedIds.has(session.sessionId)
            && (!fixture.awaitingOpen || session.sessionId !== west.sessionId));
          if (fixture.legacyAlias) visibleSessions.unshift({ ...sessions[0], sessionId: 'legacy-alias',
            updatedAt: new Date(Date.parse(sessions[0].updatedAt) + 60_000).toISOString() });
          const result = { sessions: visibleSessions,
            memberId: state.member.memberId, favorites: snapshot() };
          if (fixture.reverseReads) {
            const deferred = Promise.withResolvers();
            fixture.reverseReads.push(deferred);
            await deferred.promise;
          }
          return result;
        }
        if (route.startsWith('/api/sessions/') && options?.method === 'DELETE') {
          fixture.deletedIds.add(decodeURIComponent(route.split('/').at(-1)));
          return {};
        }
        const body = JSON.parse(options.body);
        if (route === '/api/sessions' && [west.key, east.key, westPeer.key].includes(body.favoriteKey) && body.favoriteMemberId === state.member.memberId) {
          if (fixture.delayedNotFound?.key === body.favoriteKey) {
            await fixture.delayedNotFound.promise;
            throw Object.assign(new Error('Unavailable'), { status: 404 });
          }
          if (fixture.rejectNextOpen) {
            fixture.rejectNextOpen = false;
            throw Object.assign(new Error('Unavailable'), { status: 404 });
          }
          if (fixture.delayOpen && (!fixture.delayOpenKey || fixture.delayOpenKey === body.favoriteKey)) await fixture.delayOpen.promise;
          const targetSession = body.favoriteKey === west.key ? sessions[0] : (body.favoriteKey === westPeer.key ? sessions[2] : sessions[1]);
          return { session: targetSession };
        }
        if (route !== '/api/session-favorites' || body.memberId !== state.member.memberId || body.revision !== revision) {
          throw new Error('Unexpected Favorites request: ' + route);
        }
        fixture.writes.push(body.action);
        if (fixture.fail) throw new Error('Synthetic write failure');
        if (fixture.delayCommit) await fixture.delayCommit.promise;
        if (body.action === 'add' && body.key === west.key) items.push(west);
        if (body.action === 'remove') items = items.filter((entry) => entry.key !== body.key);
        if (body.action === 'move') {
          const original = items.find((entry) => entry.key === body.key);
          items = items.filter((entry) => entry !== original);
          const index = items.findIndex((entry) => entry.key === body.anchor);
          items.splice(index + Number(body.position === 'after'), 0, original);
        }
        revision += 1;
        const result = snapshot(false);
        if (fixture.editCommitted) {
          const committed = fixture.editCommitted;
          fixture.editCommitted = null;
          committed.resolve();
        }
        if (fixture.delayEdit) await fixture.delayEdit.promise;
        return { favorites: result };
      },
    });
    fixture.restore = () => { restore(); Object.assign(state, savedState); layoutFixture.renderSessions(); };
    Object.assign(state, {
      member: { memberId: 'synthetic-member' }, hosts, sessions: [], activeSessionId: null,
      selectedHostId: hosts[0].hostId, collapsedMachines: new Set(), collapsedAgents: new Set(),
      machinesSectionCollapsed: false, expandedSessionLists: new Set(),
      workspaceExpandPref: { 'fixture-West:demo': true, 'fixture-East:demo': true, 'fixture-WestPeer:demo': true },
    });
    document.querySelector('.sidebar').classList.add('open');
    await refreshSessionsStatus();
  })()`);
  try {
    const check = (condition, message) => evaluate(`if (!(${condition})) throw new Error(${JSON.stringify(`${viewport}px Favorites: ${message}`)});`);
    const disclosure = '[data-sidebar-disclosure="favorites"]';
    const stars = '.machines-section .favorite-star';
    const visible = '.favorites-section .favorite-row';
    await check(`document.querySelectorAll('${visible}').length === 8`, 'show eight by default');
    await check(`document.querySelector('.super-master-section').nextElementSibling.matches('.favorites-section')
      && document.querySelector('.favorites-section').nextElementSibling.matches('.machines-section')`, 'Favorites precedes Machines');
    await evaluate(`(() => {
      const list = document.getElementById('session-list');
      const root = document.documentElement;
      const originalTheme = root.getAttribute('data-theme');
      const favorites = list.querySelector('.favorites-section');
      const machines = favorites.nextElementSibling;
      try {
        for (const embed of [false, true]) {
          document.body.classList.toggle('embed-mode', embed);
          if (embed) favorites.remove(); // The renderer omits Favorites in embed mode.
          const expected = embed ? ['machines', 'room'] : ['super-master', 'favorites', 'machines', 'room', 'game-room-nav'];
          for (const theme of ['business', 'tech', 'playful']) {
            root.dataset.theme = theme;
            const dividerColor = getComputedStyle(list.querySelector('.sm-pinned-card')).borderTopColor;
            const sections = [...list.querySelectorAll(':scope > .sidebar-section')].filter((el) => el.getClientRects().length);
            const context = '${viewport}px / ' + theme + (embed ? ' / embed' : '');
            if (sections.length !== expected.length) throw new Error(context + ': unexpected visible sidebar sections');
            sections.forEach((section, index) => {
              const next = sections[index + 1];
              const style = getComputedStyle(section);
              const gap = next ? next.getBoundingClientRect().top - section.getBoundingClientRect().bottom : 0;
              if (!section.classList.contains(expected[index] + '-section') ||
                style.borderBottomWidth !== (next ? '1px' : '0px') ||
                (next && (style.borderBottomStyle !== 'solid' || style.borderBottomColor !== dividerColor || Math.abs(gap - 8) > 0.5)) ||
                style.paddingBottom !== (next ? '8px' : '0px') || (!next && style.marginBottom !== '0px') ||
                section.scrollWidth > section.clientWidth + 1) {
                throw new Error(context + ': inconsistent divider, spacing or width for ' + expected[index]);
              }
            });
          }
        }
      } finally {
        document.body.classList.remove('embed-mode');
        list.insertBefore(favorites, machines);
        if (originalTheme === null) root.removeAttribute('data-theme');
        else root.setAttribute('data-theme', originalTheme);
      }
    })()`);
    await activate(disclosure, viewport > 390);
    await check(`!document.querySelector('${visible}')`, 'collapse works');
    await activate(disclosure);
    await evaluate(`favoritesProbe.delayCommit = Promise.withResolvers()`);
    await activate(stars, viewport > 390);
    await evaluate(`
      favoritesProbe.reverseReads = [];
      favoritesProbe.preEditRead = layoutFixture.refreshSessionsStatus();
      favoritesProbe.staleEditList = favoritesProbe.reverseReads[0];
      favoritesProbe.reverseReads = null;
      favoritesProbe.delayCommit.resolve();
      favoritesProbe.delayCommit = null;
    `);
    await check(`favoritesProbe.writes.join() === 'add' && !favoritesProbe.opened.length
      && document.querySelector('${stars}').getAttribute('aria-pressed') === 'true'`, 'star works without opening its row');
    await evaluate(`favoritesProbe.staleEditList.resolve(); favoritesProbe.preEditRead`);
    await check(`document.querySelector('${stars}').getAttribute('aria-pressed') === 'true'`,
      'a list captured before the add cannot erase the newly saved star');
    await activate('.favorites-section .workspace-more-btn');
    await check(`document.querySelectorAll('${visible}').length === 9`, 'show more includes the newest addition');
    const last = '.favorite-item:nth-last-of-type(1)';
    await check(`Array.from(document.querySelectorAll('.favorite-source')).at(-1).textContent.endsWith('-West')`, 'appended in saved order');
    await activate(`${last} .favorite-more`);
    await activate(`${last} [data-favorite-control^="up:"]`);
    await check(`Array.from(document.querySelectorAll('.favorite-source')).at(-2).textContent.endsWith('-West')`, 'keyboard/touch reordering persists');
    const westRow = '.favorite-item:has(.favorite-details)';
    await check(`document.querySelector('${westRow} .favorite-details').textContent.includes('Synthetic Workspace → Same session title')
      && document.querySelector('${westRow} .favorite-details').textContent.includes('/synthetic/demo')`, 'full path is available on touch and keyboard');
    await evaluate(`favoritesProbe.legacyAlias = true; layoutFixture.refreshSessionsStatus()`);
    await check(`Array.from(document.querySelectorAll('[data-favorite-original]')).some((row) =>
      row.dataset.favoriteOriginal === JSON.stringify(['legacy-alias']))`, 'a newer duplicate binding initially represents the native session');
    await activate(`${westRow} [data-favorite-control^="locate:"]`);
    await check(`document.activeElement?.dataset.favoriteOriginal === JSON.stringify(['synthetic-0'])`, 'locate focuses the exact Hub binding');
    await evaluate(`
      favoritesProbe.nativeSummary = layoutFixture.state.hosts[0].workspaceTree[0].sessions;
      layoutFixture.state.hosts[0].workspaceTree[0].sessions = [];
      layoutFixture.renderSessions();
    `);
    await activate(`${westRow} [data-favorite-control^="locate:"]`);
    await check(`document.activeElement?.dataset.favoriteOriginal === JSON.stringify(['synthetic-0'])`,
      'locate keeps the exact Hub binding when the bounded summary omits it');
    await evaluate(`(async () => {
      layoutFixture.state.hosts[0].workspaceTree[0].sessions = favoritesProbe.nativeSummary;
      favoritesProbe.legacyAlias = false;
      favoritesProbe.awaitingBinding = favoritesProbe.awaitingOpen = true;
      await layoutFixture.refreshSessionsStatus();
      favoritesProbe.reverseReads = [];
      favoritesProbe.preOpenRead = layoutFixture.refreshSessionsStatus();
      favoritesProbe.oldSessionList = favoritesProbe.reverseReads[0];
      favoritesProbe.reverseReads = null;
      favoritesProbe.awaitingOpen = false;
    })()`);
    await activate(`${westRow} .favorite-open`);
    await check(`favoritesProbe.opened.length === 1 && favoritesProbe.opened[0].id === 'synthetic-0'
      && favoritesProbe.opened[0].opts.expandTree === false`, 'open original directly without requiring tree expansion');
    await evaluate(`(async () => {
      const { state, refreshSessionsStatus, renderSessions } = layoutFixture;
      const game = state.gameRoom;
      state.gameRoom = { ...game, active: false };
      state.activeSessionId = 'synthetic-0';
      state.pendingApproval = { title: 'Synthetic approval' };
      favoritesProbe.oldSessionList.resolve();
      await favoritesProbe.preOpenRead;
      renderSessions();
      if (!state.sessions.some((row) => row.sessionId === 'synthetic-0')) {
        throw new Error('Pre-open session list must not discard the new native binding');
      }
      await refreshSessionsStatus();
      const open = document.querySelector('.favorite-item:has(.favorite-details) .favorite-open');
      if (open.getAttribute('aria-current') !== 'true' || !open.title.includes('待确认审批')) {
        throw new Error('Opened native Favorite must show current and pending status before its next binding snapshot');
      }
      if (document.querySelectorAll('.favorite-open[aria-current="true"]').length !== 1) {
        throw new Error('Identical native session IDs on other hosts must not be current');
      }
      state.gameRoom = { ...game, active: true };
      renderSessions();
      if (document.querySelector('.favorite-open[aria-current="true"]')) {
        throw new Error('A retained session ID must not mark Favorites current in Game Room');
      }
      state.gameRoom = game;
      state.activeSessionId = null;
      state.pendingApproval = null;
      favoritesProbe.awaitingBinding = false;
      await refreshSessionsStatus();
    })()`);
    await evaluate(`document.querySelector('.sidebar').classList.add('open'); favoritesProbe.fail = true`);
    await activate(`${westRow} .favorite-star`);
    await check(`document.querySelector('.favorite-notice[role="alert"]').textContent.includes('Synthetic write failure')
      && document.querySelector('${westRow} .favorite-star').getAttribute('aria-pressed') === 'true'`, 'write failure retains the saved state and is visible');
    await evaluate(`favoritesProbe.fail = false; document.querySelector('.session-list').scrollTop = 0`);
    await check(`Array.from(document.querySelectorAll('.favorite-source')).every((el) => {
      const bounds = el.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      return bounds.height > 0 && [...range.getClientRects()].every((rect) => rect.right <= bounds.right + 1);
    }) && document.querySelector('.favorites-section').scrollWidth <= document.querySelector('.favorites-section').clientWidth`,
    'long Machine and Agent names remain fully readable without horizontal overflow');
    for (let index = 0; index < 5; index++) await activate(`${westRow} [data-favorite-control^="up:"]`);
    await evaluate(`document.querySelector('.session-list').scrollTop = 0`);
    await check(`Array.from(document.querySelectorAll('.favorite-source')).slice(0, 3).map((el) => el.textContent).join()
      === 'SyntheticBuildMachineWithSharedPrefix-East · SyntheticAgentWithSharedPrefix-East,SyntheticBuildMachineWithSharedPrefix-West · SyntheticAgentWithSharedPrefix-Peer,SyntheticBuildMachineWithSharedPrefix-West · SyntheticAgentWithSharedPrefix-West'`,
    'same-title sessions visibly distinguish different machines and same-machine different agents');
    const peerItem = `.favorite-item:has([data-favorite-control$='["synthetic-peer"]'])`;
    await activate(`${peerItem} .favorite-more`);
    await activate(`${peerItem} [data-favorite-control^="locate:"]`);
    await check(`document.activeElement?.dataset.favoriteOriginal === JSON.stringify(['synthetic-peer'])`,
      'same-machine same-title Favorite locates its exact Agent original');
    await activate(`${peerItem} .favorite-open`);
    await check(`favoritesProbe.opened.at(-1)?.id === 'synthetic-peer' && favoritesProbe.opened.at(-1)?.opts.expandTree === false`,
      'same-machine same-title Favorite opens its exact Agent original');
    const westItem = `.favorite-item:has([data-favorite-control$='["synthetic-0"]'])`;
    await evaluate(`favoritesProbe.opened.splice(1); document.querySelector('.sidebar').classList.add('open'); document.querySelector('.session-list').scrollTop = 0`);
    await activate(`${westItem} .favorite-more`);
    await capture();
    const eastOpen = `.favorite-item:has([data-favorite-control$='["synthetic-1"]']) .favorite-open`;
    await evaluate(`favoritesProbe.delayOpen = Promise.withResolvers(); favoritesProbe.delayOpenKey = JSON.stringify(['synthetic-0'])`);
    await activate(`${westRow} .favorite-open`);
    await evaluate(`document.querySelector('.sidebar').classList.add('open')`);
    await activate(eastOpen);
    await evaluate(`favoritesProbe.delayOpen.resolve(); favoritesProbe.delayOpen = null; favoritesProbe.delayOpenKey = null`);
    await check(`favoritesProbe.opened.slice(1).map(({ id }) => id).join() === 'synthetic-1'`, 'a slower earlier open cannot replace the last selection');
    await evaluate(`document.querySelector('.sidebar').classList.add('open'); favoritesProbe.delayOpen = Promise.withResolvers()`);
    await activate(eastOpen);
    await evaluate(`
      favoritesProbe.hideWest = true;
      favoritesProbe.reverseReads = [];
      favoritesProbe.aclRead = layoutFixture.refreshSessionsStatus();
      favoritesProbe.aclList = favoritesProbe.reverseReads[0];
      favoritesProbe.reverseReads = null;
      favoritesProbe.delayOpen.resolve();
      favoritesProbe.delayOpen = null;
    `);
    const westVisible = `Array.from(document.querySelectorAll('.favorite-source')).some((source) => source.textContent.endsWith('-West'))`;
    await evaluate(`favoritesProbe.aclList.resolve(); favoritesProbe.aclRead`);
    await check(`!(${westVisible})`, 'opening another item does not discard an overlapping ACL refresh');
    await evaluate(`
      favoritesProbe.opened.splice(1);
      favoritesProbe.hideWest = false;
      document.querySelector('.sidebar').classList.add('open');
      layoutFixture.refreshSessionsStatus();
    `);
    await evaluate(`
      favoritesProbe.reorderedList = favoritesProbe.delayList = Promise.withResolvers();
      void (favoritesProbe.earlierAclRead = layoutFixture.refreshSessionsStatus());
    `);
    await activate(`${westRow} [data-favorite-control^="up:"]`);
    await evaluate(`
      favoritesProbe.hideWest = true;
      favoritesProbe.reorderedList.resolve();
      favoritesProbe.earlierAclRead;
    `);
    await check(`!(${westVisible})`, 'a list issued before a successful edit still applies fresh revocation');
    await evaluate(`favoritesProbe.hideWest = false; layoutFixture.refreshSessionsStatus()`);
    await evaluate(`
      favoritesProbe.sameRevList = favoritesProbe.delayList = Promise.withResolvers();
      void (favoritesProbe.sameRevRead = layoutFixture.refreshSessionsStatus());
      favoritesProbe.sameRevCommitted = favoritesProbe.editCommitted = Promise.withResolvers();
      favoritesProbe.delayEdit = Promise.withResolvers();
    `);
    await activate(`${westRow} [data-favorite-control^="down:"]`);
    await evaluate(`(async () => {
      await favoritesProbe.sameRevCommitted.promise;
      favoritesProbe.hideWest = true;
      favoritesProbe.sameRevList.resolve();
      await favoritesProbe.sameRevRead;
    })()`);
    await check(`!(${westVisible})`, 'list returning first for the same revision hides revoked Favorite');
    await evaluate(`favoritesProbe.delayEdit.resolve(); favoritesProbe.delayEdit = null`);
    await check(`!(${westVisible})`, 'delayed save response for the same revision cannot restore revoked Favorite');
    await evaluate(`favoritesProbe.hideWest = false; layoutFixture.refreshSessionsStatus()`);
    await evaluate(`
      favoritesProbe.delayedNotFound = { ...Promise.withResolvers(), key: JSON.stringify(['synthetic-0']) };
      favoritesProbe.delayOpen = Promise.withResolvers();
      favoritesProbe.delayOpenKey = JSON.stringify(['synthetic-1']);
    `);
    await activate(`${westRow} .favorite-open`);
    await activate(eastOpen);
    await evaluate(`
      favoritesProbe.hideWest = true;
      favoritesProbe.delayedNotFound.resolve();
    `);
    await check(`!(${westVisible})`, 'an earlier open 404 removes the affected Favorite');
    await evaluate(`favoritesProbe.delayOpen.resolve()`);
    await check(`favoritesProbe.opened.slice(1).map(({ id }) => id).join() === 'synthetic-1'`, 'the 404 does not cancel a newer open of another Favorite');
    await evaluate(`
      favoritesProbe.opened.splice(1);
      favoritesProbe.hideWest = false;
      favoritesProbe.delayedNotFound = null;
      favoritesProbe.delayOpen = null;
      favoritesProbe.delayOpenKey = null;
      document.querySelector('.sidebar').classList.add('open');
      layoutFixture.refreshSessionsStatus();
    `);
    await evaluate(`favoritesProbe.delayEdit = Promise.withResolvers(); favoritesProbe.hideWest = true`);
    await activate(`${westRow} [data-favorite-control^="down:"]`);
    await evaluate(`layoutFixture.refreshSessionsStatus()`);
    await check(`!(${westVisible})`, 'newer ACL removal applies while a write is pending');
    await evaluate(`favoritesProbe.delayEdit.resolve()`);
    await check(`!(${westVisible})`, 'late write cannot restore revoked metadata');
    await evaluate(`favoritesProbe.hideWest = false; layoutFixture.refreshSessionsStatus()`);
    await evaluate(`
      favoritesProbe.oldRead = favoritesProbe.delayList = Promise.withResolvers();
      favoritesProbe.pendingRead = layoutFixture.refreshSessionsStatus().catch(() => {});
      favoritesProbe.delayEdit = Promise.withResolvers();
    `);
    await activate(`${westRow} [data-favorite-control^="up:"]`);
    await evaluate(`
      favoritesProbe.denySessionList = true;
      favoritesProbe.oldRead.resolve();
      favoritesProbe.pendingRead;
    `);
    await evaluate(`favoritesProbe.delayEdit.resolve()`);
    await check(`!document.querySelector('${visible}')`, 'a denial from an earlier request fences newer in-flight edit responses');
    await evaluate(`favoritesProbe.denySessionList = false; layoutFixture.refreshSessionsStatus()`);
    await evaluate(`favoritesProbe.delayOpen = Promise.withResolvers()`);
    await activate(`${westRow} .favorite-open`);
    await evaluate(`favoritesProbe.denySessionList = true; layoutFixture.refreshSessionsStatus().catch(() => {})`);
    await evaluate(`favoritesProbe.delayOpen.resolve()`);
    await check(`favoritesProbe.opened.length === 1 && !document.querySelector('${visible}')`, 'late open cannot survive newer authorization failure');
    await evaluate(`favoritesProbe.denySessionList = false; layoutFixture.refreshSessionsStatus()`);
    await evaluate(`favoritesProbe.delayOpen = Promise.withResolvers()`);
    await activate(`${westRow} .favorite-open`);
    await evaluate(`
      favoritesProbe.rejectNextOpen = favoritesProbe.hideWest = true;
      favoritesProbe.recoveryRead = favoritesProbe.delayList = Promise.withResolvers();
    `);
    await activate(`${westRow} .favorite-open`);
    await evaluate(`favoritesProbe.delayOpen.resolve()`);
    await check(`favoritesProbe.opened.length === 1 && !(${westVisible})`, 'open 404 hides the row and fences earlier opens before refresh completes');
    await evaluate(`favoritesProbe.recoveryRead.resolve(); favoritesProbe.hideWest = false; layoutFixture.refreshSessionsStatus()`);
    await evaluate(`favoritesProbe.delayEdit = Promise.withResolvers()`);
    await activate(`${westRow} [data-favorite-control^="down:"]`);
    await evaluate(`(async () => {
      const confirm = window.confirm;
      try {
        window.confirm = () => true;
        await layoutFixture.deleteWebSession('synthetic-1', 'Same session title');
      } finally { window.confirm = confirm; }
      favoritesProbe.delayEdit.resolve();
    })()`);
    await check(`Array.from(document.querySelectorAll('.favorite-primary .tree-session-title'))
      .filter((title) => title.textContent === 'Same session title').length === 2`, 'delete fences a delayed edit that still contains the deleted Favorite');
    await activate(`${westRow} .favorite-star`);
    await check(`!Array.from(document.querySelectorAll('.favorite-source')).some((source) => source.textContent.endsWith('-West'))`, 'unstar removes the row');
    await evaluate(`(async () => {
      const { state, deleteWebSession } = layoutFixture;
      favoritesProbe.reverseReads = [];
      const confirm = window.confirm;
      try {
        window.confirm = () => true;
        await deleteWebSession('extra-0', 'Saved fixture 0');
        await deleteWebSession('extra-1', 'Saved fixture 1');
      } finally { window.confirm = confirm; }
      favoritesProbe.reverseReads[1].resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      favoritesProbe.reverseReads[0].resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (state.sessions.some((row) => row.sessionId === 'extra-0' || row.sessionId === 'extra-1')
        || [...document.querySelectorAll('.favorite-primary .tree-session-title')].some((row) => /^Saved fixture [01]$/.test(row.textContent))) {
        throw new Error('Older post-delete refresh resurrected a deleted session');
      }
      favoritesProbe.reverseReads = null;
    })()`);
    await evaluate(`Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }); window.dispatchEvent(new Event('offline'))`);
    await check(`!document.querySelector('${visible}') && document.querySelector('.favorite-notice').textContent.includes('离线')`, 'offline hides stale results with an explanation');
    await evaluate(`delete navigator.onLine; layoutFixture.state.member = { memberId: 'different-member' }; layoutFixture.renderSessions()`);
    await check(`!document.querySelector('${visible}')`, 'another member cannot see the previous snapshot');
    console.log(`[verify-web-mobile] Favorites ${viewport}px: visible provenance, direct open/locate, reordering, unstar, write failure, offline and account switch.`);
  } finally {
    await evaluate(`delete navigator.onLine; favoritesProbe.restore(); delete window.favoritesProbe`);
  }
}

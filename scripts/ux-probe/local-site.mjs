import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../web/', import.meta.url));
const boot = 'bootstrap().catch((err) => showBootError(err && err.message));';
const seam = `window.uxFixture = {
  state, embedState, showLogin, showApp, renderHosts, renderSessions, renderMessages, renderExecutionModes,
  handleHubEvent, loadMessages, loadEarlierMessages, currentFavorites, refreshSessionsStatus, deleteWebSession,
  syncComposerActionButtons, renderApproval, renderReadonlyWatchBanner, renderQueueBanner,
  refreshQueue, syncSuperMasterAndSessionState, showTurnRailPreview,
  renderPendingAttachments, renderReplyQuoteBanner, loadSessions, selectSession, openSessionRenameModal
}; showLogin(false);`;

export async function serveLocalSite({ bootstrap = false } = {}) {
  const app = await fs.readFile(path.join(root, 'app.js'), 'utf8');
  assert.ok(app.includes(boot), 'Local fixture bootstrap seam changed; update the probe.');
  const unexpected = [];
  const server = http.createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      // Chromium may request its default favicon even when no icon link points here.
      if (pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      // showApp() refreshes the Decision Inbox badge immediately; offline fixtures serve an empty inbox unless mocked by page.route().
      if (req.method === 'GET' && pathname === '/api/decisions') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, pendingCount: 0, decisions: [] }));
        return;
      }
      const name = pathname === '/' ? 'index.html' : pathname.slice(1);
      const file = path.resolve(root, name);
      if (!file.startsWith(`${path.resolve(root)}${path.sep}`)) {
        res.writeHead(403); res.end(); return;
      }
      const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
        '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      const content = name === 'app.js' ? (bootstrap ? app : app.replaceAll(boot, seam)) : await fs.readFile(file);
      res.end(content);
    } catch (error) {
      unexpected.push(`${req.url}: ${error.code || error.message}`);
      res.writeHead(500); res.end('Local fixture request failed');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`, unexpected,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Uses the same in-memory bootstrap seam as measure-sidebar-layout; no source files are changed.
export function renderLocalState(mode) {
  const app = window.uxFixture;
  if (!app) throw new Error('Local app fixture did not initialize.');
  const q = (selector) => document.querySelector(selector);
  if (mode === 'login') { app.showLogin(false); return; }
  const { state } = app;
  state.member = { memberId: 'probe', displayName: 'UX Probe', role: 'member' };
  const updatedAt = '2026-12-01T00:00:00Z';
  state.hosts = ['dsh', 'copilot-cli'].map((adapterType, i) => ({
    hostId: `host-${i}`, displayName: `Probe ${adapterType}`, adapterType, machine: `machine-${i}`, online: true,
    workspaceTree: [{ workspaceId: 'repo', title: 'web-agent-hub', path: 'repo',
      sessions: i === 1 ? [{ sessionId: 'native', title: 'Readonly chat', updatedAt }] : [] }],
  }));
  state.sessions = [
    { sessionId: 'chat', hostId: 'host-0', workspaceId: 'repo', title: 'UX probe chat', updatedAt },
    { sessionId: 'watch', hostId: 'host-1', dshSessionId: 'native', title: 'Readonly chat', updatedAt },
  ];
  state.activeSessionId = mode === 'readonly' ? 'watch' : 'chat';
  state.selectedHostId = 'host-0';
  state.messages = [
    { messageId: 'one', role: 'user', content: 'Please inspect the mobile layout.', createdAt: updatedAt },
    { messageId: 'two', role: 'assistant', content: 'Layout is ready for review.\n\n- Mobile composer\n- Desktop sidebar', createdAt: updatedAt },
  ];
  state.streamingTurnId = mode === 'streaming' ? 'probe-turn' : null;
  state.pendingApproval = mode === 'approval' ? { title: 'Confirm operation', summary: 'Run the local verification command' } : null;
  state.queuedTurns = mode === 'streaming' ? [{ id: 'queued', sessionId: 'chat', prompt: 'Review the next change', attachments: [] }] : [];
  state.workspaceExpandPref = { 'host-0:repo': true, 'host-1:repo': true };
  app.showApp();
  app.renderSessions();
  app.renderExecutionModes();
  app.renderMessages();
  q('#prompt-input').value = mode === 'streaming' ? 'Continue with this change' : '';
  const model = q('#model-select');
  model.classList.remove('hidden');
  if (!model.options.length) model.add(new Option('Probe model', 'fixture'));
  app.syncComposerActionButtons();
  app.renderReadonlyWatchBanner();
  app.renderApproval();
  app.renderQueueBanner();
  q('.sidebar').classList.remove('open');
  q('.sidebar-backdrop').classList.add('hidden');
  q('#admin-modal').classList.add('hidden');
}

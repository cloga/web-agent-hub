import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_WORKSPACE_PANES = Object.freeze([
  { id: 'game-room', elementId: 'game-room-view', moduleFile: 'web/game-room.js' },
  { id: 'device', elementId: 'device-workspace-view', moduleFile: 'web/device-control.js' },
  { id: 'integrations', elementId: 'integrations-view', moduleFile: 'web/integrations-ui.js' },
]);

const FOOTER_DIALOG_ALLOWLIST = new Set(['tool-telemetry-open', 'devices-btn']);

export function verifyUiShellGuardrails(repoRoot) {
  const indexHtmlPath = path.join(repoRoot, 'web', 'index.html');
  const shellJsPath = path.join(repoRoot, 'web', 'workspace-shell.js');
  const shellCssPath = path.join(repoRoot, 'web', 'workspace-shell.css');
  const docPath = path.join(repoRoot, 'docs', 'ui-shell-contract.md');
  const errors = [];

  for (const [rel, abs] of [
    ['web/index.html', indexHtmlPath],
    ['web/workspace-shell.js', shellJsPath],
    ['web/workspace-shell.css', shellCssPath],
    ['docs/ui-shell-contract.md', docPath],
  ]) {
    if (!fs.existsSync(abs)) errors.push(`Missing required UI shell file: ${rel}`);
  }
  if (errors.length > 0) {
    throw new Error(`UI shell guardrails failed:\n  - ${errors.join('\n  - ')}`);
  }

  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  if (!/<link\b[^>]*href="\/workspace-shell\.css"/.test(html)) {
    errors.push('web/index.html must load /workspace-shell.css.');
  }
  if (!/<script\b[^>]*src="\/workspace-shell\.js"/.test(html)) {
    errors.push('web/index.html must load /workspace-shell.js.');
  }

  // Extract <main class="chat-main"> ... </main> and <aside id="sidebar"> ... </aside>
  const mainMatch = /<main\b[^>]*class="[^"]*\bchat-main\b[^"]*"[^>]*>([\s\S]*?)<\/main>/i.exec(html);
  if (!mainMatch) {
    errors.push('web/index.html must declare <main class="chat-main">.');
  }
  const mainHtml = mainMatch ? mainMatch[1] : '';

  for (const pane of REQUIRED_WORKSPACE_PANES) {
    const sectionRe = new RegExp(
      `<section\\b[^>]*id="${pane.elementId}"[^>]*data-workspace-pane="${pane.id}"[^>]*>`
      + `|<section\\b[^>]*data-workspace-pane="${pane.id}"[^>]*id="${pane.elementId}"[^>]*>`,
      'i',
    );
    if (!sectionRe.test(mainHtml)) {
      errors.push(`web/index.html: top-level workspace pane #${pane.elementId} (data-workspace-pane="${pane.id}") must live inside <main class="chat-main">.`);
    }
    const modAbs = path.join(repoRoot, pane.moduleFile);
    const modSrc = fs.existsSync(modAbs) ? fs.readFileSync(modAbs, 'utf8') : '';
    if (!/\bHubWorkspaceShell\b/.test(modSrc) || !/\bregisterPane\b/.test(modSrc) || !/\bactivatePane\b/.test(modSrc)) {
      errors.push(`${pane.moduleFile}: must integrate with HubWorkspaceShell (registerPane + activatePane).`);
    }
  }

  // Every data-workspace-pane declared anywhere in web/index.html must live inside <main class="chat-main"> and register on HubWorkspaceShell
  const allDeclaredPanes = [...html.matchAll(/\bdata-workspace-pane="([^"]+)"/gi)].map((m) => m[1]);
  const mainDeclaredPanes = new Set([...mainHtml.matchAll(/\bdata-workspace-pane="([^"]+)"/gi)].map((m) => m[1]));
  const webDir = path.join(repoRoot, 'web');
  const allWebJs = fs.existsSync(webDir)
    ? fs.readdirSync(webDir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js')).map((f) => fs.readFileSync(path.join(webDir, f), 'utf8')).join('\n')
    : '';
  const registeredPanes = new Set(
    [...allWebJs.matchAll(/\bregisterPane(?:\?\.)?\s*\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]),
  );
  for (const paneId of new Set(allDeclaredPanes)) {
    if (!mainDeclaredPanes.has(paneId)) {
      errors.push(`web/index.html: data-workspace-pane="${paneId}" must be placed inside <main class="chat-main">.`);
    }
    if (!registeredPanes.has(paneId)) {
      errors.push(`web/: data-workspace-pane="${paneId}" has no matching HubWorkspaceShell.registerPane('${paneId}', ...) registration.`);
    }
  }

  // Integrations must never regress back into a modal backdrop popup
  if (/id="integrations-modal(?:-backdrop)?"/.test(html)) {
    errors.push('web/index.html: #integrations-modal / #integrations-modal-backdrop is forbidden; Integrations must render in #integrations-view inside <main class="chat-main">.');
  }

  // Sidebar top-level entries outside footer utilities must never open modal dialogs
  const sidebarMatch = /<aside\b[^>]*id="sidebar"[^>]*>([\s\S]*?)<\/aside>/i.exec(html);
  if (sidebarMatch) {
    const sidebarHtml = sidebarMatch[1];
    for (const btnMatch of sidebarHtml.matchAll(/<button\b([^>]*)>/gi)) {
      const attrs = btnMatch[1] || '';
      if (!/aria-haspopup\s*=\s*"dialog"/i.test(attrs)) continue;
      const idMatch = /\bid\s*=\s*"([^"]+)"/i.exec(attrs);
      const id = idMatch ? idMatch[1] : '(anonymous)';
      if (!FOOTER_DIALOG_ALLOWLIST.has(id)) {
        errors.push(`web/index.html: sidebar button #${id} declares aria-haspopup="dialog"; top-level sidebar destinations must open a right-side data-workspace-pane inside <main class="chat-main"> instead of a modal popup.`);
      }
    }
  }

  // Verify single-expand accordion helper is wired in web/app.js
  const appSrc = fs.readFileSync(path.join(repoRoot, 'web', 'app.js'), 'utf8');
  if (!/createSidebarAccordion|expandOnlySection/.test(appSrc)
    || !/reconcileSingleExpand|reconcile\s*\(/.test(appSrc)) {
    errors.push('web/app.js: must enforce single-expand sidebar accordion via HubWorkspaceShell.');
  }

  if (errors.length > 0) {
    throw new Error(
      `UI shell contract guardrail failed (see docs/ui-shell-contract.md):\n  - ${errors.join('\n  - ')}`,
    );
  }

  return {
    panes: REQUIRED_WORKSPACE_PANES.map((p) => p.id),
    panesChecked: REQUIRED_WORKSPACE_PANES.length,
  };
}

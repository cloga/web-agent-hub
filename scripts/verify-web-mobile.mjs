#!/usr/bin/env node
/**
 * Deterministic mechanical guardrail for `web/` mobile-first UX, CSP safety,
 * CSS token integrity, and mobile cache-busting. Runs in CI on every push/PR.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { measureSidebarLayout } from './measure-sidebar-layout.mjs';
import { verifyLiveTurnProgress, verifyLiveTurnTimers } from './verify-live-turn-timers.mjs';
import { verifyQueueUi } from './verify-queue-ui.mjs';
import { verifyAzureUi } from './verify-azure-ui.mjs';
import { verifyCacheBusting } from './verify-repo-guardrails.mjs';
import { verifyEmbedMode } from './verify-embed-mode.mjs';
import { verifyDecisionInboxUi } from './verify-decision-inbox-ui.mjs';
import { verifyExperienceUi } from './verify-experience-ui.mjs';
import { verifySuperMasterWorkOrderLinks, verifySuperMasterUi } from './verify-super-master-ui.mjs';
import { verifyDispatchOwnershipUi } from './verify-dispatch-ownership-ui.mjs';
import { verifyVoiceprintScriptOrder, verifyVoiceprintUi } from './verify-voiceprint-ui.mjs';

const root = process.cwd();
const staticOnly = process.argv.includes('--static-only');
const htmlPath = path.join(root, 'web', 'index.html');
const cssPath = path.join(root, 'web', 'styles.css');
const appJsPath = path.join(root, 'web', 'app.js');
const gameRoomJsPath = path.join(root, 'web', 'game-room.js');
const mcpSettingsJsPath = path.join(root, 'web', 'mcp-settings.js');
const i18nJsPath = path.join(root, 'web', 'i18n.js');
const qrJsPath = path.join(root, 'web', 'qr.js');
const queueJsPath = path.join(root, 'web', 'queue-manager.js');
const azureJsPath = path.join(root, 'web', 'azure-auth.js');
const copilotAuthJsPath = path.join(root, 'web', 'copilot-auth.js');
const embedJsPath = path.join(root, 'web', 'embed.js');

const MAX_APP_JS_LINES = 19700;

const html = fs.readFileSync(htmlPath, 'utf8');
const baseCss = fs.readFileSync(cssPath, 'utf8');
const linkedStyleFiles = [...html.matchAll(/<link\b[^>]*rel=["'](?:stylesheet|x-lazy-stylesheet)["'][^>]*href=["']\/(styles(?:-[a-z0-9-]+)?\.css)["'][^>]*>/gi)]
  .map((m) => m[1]);
const styleEntries = (linkedStyleFiles.length > 0 ? linkedStyleFiles : ['styles.css'])
  .map((file) => [`web/${file}`, file === 'styles.css' ? baseCss : fs.readFileSync(path.join(root, 'web', file), 'utf8')]);
const css = styleEntries.map(([, src]) => src).join('\n');
const appJs = fs.readFileSync(appJsPath, 'utf8');
const timelineJs = fs.readFileSync(path.join(root, 'web', 'live-stream-timeline.js'), 'utf8');
const traceJs = fs.readFileSync(path.join(root, 'web', 'execution-trace.js'), 'utf8');
const projectsJs = fs.readFileSync(path.join(root, 'web', 'projects.js'), 'utf8');
const gameRoomJs = fs.existsSync(gameRoomJsPath) ? fs.readFileSync(gameRoomJsPath, 'utf8') : null;
const mcpSettingsJs = fs.existsSync(mcpSettingsJsPath) ? fs.readFileSync(mcpSettingsJsPath, 'utf8') : null;
const i18nJs = fs.readFileSync(i18nJsPath, 'utf8');
const brandingJs = fs.readFileSync(path.join(root, 'web', 'branding.js'), 'utf8');
const qrJs = fs.readFileSync(qrJsPath, 'utf8');
const queueJs = fs.readFileSync(queueJsPath, 'utf8');
const azureJs = fs.readFileSync(azureJsPath, 'utf8');
const copilotAuthJs = fs.readFileSync(copilotAuthJsPath, 'utf8');
const embedJs = fs.readFileSync(embedJsPath, 'utf8');
const inboxJsPath = path.join(root, 'web', 'decision-inbox.js');
const inboxJs = fs.readFileSync(inboxJsPath, 'utf8');

const errors = [];

verifyVoiceprintScriptOrder(html);
const appJsLineCount = appJs.split(/\r?\n/).length;
if (appJsLineCount > MAX_APP_JS_LINES) {
  errors.push(`web/app.js line-count ratchet exceeded: ${appJsLineCount} lines > MAX_APP_JS_LINES (${MAX_APP_JS_LINES}). Extract new features into standalone web/*.js modules instead of growing web/app.js.`);
}
if (gameRoomJs === null) errors.push('web/game-room.js: required extracted module is missing.');
if (mcpSettingsJs === null) errors.push('web/mcp-settings.js: required extracted module is missing.');
if (!/\[hidden\][^{]*\{[^}]*display:\s*none\s*!important/i.test(css)) {
  errors.push('web/styles.css must define a global `[hidden] { display: none !important; }` rule so component `display: flex/grid` rules cannot override HTML `hidden`.');
}

{
  const merge = vm.runInNewContext(`${timelineJs}\n${traceJs}\nwindow.HubExecutionTrace.mergeStreamTextWithProgress`,
    { window: {} });
  let stream = merge({ text: '' }, { delta: 'Checking a long list of logs' });
  stream = merge(stream, { delta: '', textEpoch: 1 });
  assert.equal(stream.text, '');
  stream = merge(stream, { text: 'Checking a long list of logs' }, true);
  assert.equal(stream.text, '', 'a late reconnect snapshot cannot resurrect archived text');
  stream = merge(stream, { delta: 'Reading source now', textEpoch: 1 });
  stream = merge(stream, { text: 'Fixed.', textEpoch: 2 }, true);
  assert.equal(stream.text, 'Fixed.', 'a newer snapshot replaces even a longer preview');
  stream = merge(stream, { delta: ' late progress', textEpoch: 1 });
  assert.equal(stream.text, 'Fixed.');
  stream = merge({ text: '' }, { text: 'Fix', textEpoch: 0, textEnd: 3 }, true);
  assert.equal(merge(stream, { delta: 'Fixed.', textEpoch: 0, textEnd: 6 }).text, 'Fixed.');
  stream = merge({ text: '' }, { delta: 'ed.', textEpoch: 1, textEnd: 6 });
  assert.equal(merge(stream, { text: 'Fixed.', textEpoch: 1, textEnd: 6 }, true).text, 'Fixed.');
  stream = merge({ text: '' }, { delta: 'end', textEpoch: 2, textEnd: 20010 });
  const late = merge(stream, { text: 'early snapshot', textEpoch: 2, textEnd: 14 }, true);
  assert.equal(late.text, 'end', 'a disjoint snapshot must not splice unrelated text onto the live suffix');
  assert.equal(late.textEnd, 20010);
  assert.equal(merge(late, { text: 'the ', textEpoch: 2, textEnd: 20007 }, true).text, 'the end',
    'a directly adjacent snapshot can recover the missing prefix');
}

// The engine baseline is same-origin only; deploy-time overrides are tested separately.
{
  const config = JSON.parse(fs.readFileSync(path.join(root, 'web', 'staticwebapp.config.json'), 'utf8'));
  const frameAncestors = (headers) => (headers?.['Content-Security-Policy'] || '')
    .split(';')
    .map((directive) => directive.trim().split(/\s+/))
    .filter(([name]) => name === 'frame-ancestors');
  for (const route of ['/embed', '/embed.html']) {
    const entry = config.routes.find((entry) => entry.route === route);
    const headers = entry?.headers;
    assert.equal(entry?.rewrite, '/index.html', `${route}: must reuse the main chat engine.`);
    assert.ok(headers['Content-Security-Policy'].includes("media-src 'self' blob: data:"),
      `${route}: iframe must retain main-engine media support.`);
    assert.deepEqual(frameAncestors(headers), [
      ['frame-ancestors', "'self'"],
    ], `${route}: frame-ancestors must only allow the engine origin by default.`);
    assert.equal(headers['X-Frame-Options'], '', `${route}: remove the global X-Frame-Options override.`);
  }
  assert.deepEqual(frameAncestors(config.globalHeaders), [
    ['frame-ancestors', "'none'"],
  ], 'Main Portal must retain frame-ancestors none.');
  assert.equal(config.globalHeaders['X-Frame-Options'], 'DENY', 'Main Portal must retain X-Frame-Options DENY.');
}

// 1–2. Parse the classic scripts without executing them, and reject HTML sinks.
for (const [name, src] of [
  ['web/dom-helpers.js', fs.readFileSync(path.join(root, 'web', 'dom-helpers.js'), 'utf8')],
  ['web/workspace-shell.js', fs.readFileSync(path.join(root, 'web', 'workspace-shell.js'), 'utf8')],
  ['web/app.js', appJs],
  ['web/composer-menus.js', fs.readFileSync(path.join(root, 'web', 'composer-menus.js'), 'utf8')],
  ['web/live-stream-timeline.js', timelineJs],
  ['web/execution-trace.js', traceJs],
  ['web/projects.js', projectsJs],
  ['web/sidebar-collapse.js', fs.readFileSync(path.join(root, 'web', 'sidebar-collapse.js'), 'utf8')],
  ['web/attachments-preview.js', fs.readFileSync(path.join(root, 'web', 'attachments-preview.js'), 'utf8')],
  ['web/markdown-render.js', fs.readFileSync(path.join(root, 'web', 'markdown-render.js'), 'utf8')],
  ['web/admin-console.js', fs.readFileSync(path.join(root, 'web', 'admin-console.js'), 'utf8')],
  ['web/work-orders-ui.js', fs.readFileSync(path.join(root, 'web', 'work-orders-ui.js'), 'utf8')],
  ['web/work-order-detail.js', fs.readFileSync(path.join(root, 'web', 'work-order-detail.js'), 'utf8')],
  ['web/work-order-dispatch.js', fs.readFileSync(path.join(root, 'web', 'work-order-dispatch.js'), 'utf8')],
  ['web/room-members-ui.js', fs.readFileSync(path.join(root, 'web', 'room-members-ui.js'), 'utf8')],
  ['web/host-update-ui.js', fs.readFileSync(path.join(root, 'web', 'host-update-ui.js'), 'utf8')],
  ['web/sidebar-reorder.js', fs.readFileSync(path.join(root, 'web', 'sidebar-reorder.js'), 'utf8')],
  ['web/message-actions-ui.js', fs.readFileSync(path.join(root, 'web', 'message-actions-ui.js'), 'utf8')],
  ...['pwa-tts.js', 'pwa-tts-ui.js'].map((n) => [`web/${n}`, fs.readFileSync(path.join(root, 'web', n), 'utf8')]),
  ['web/super-master-policy-ui.js', fs.readFileSync(path.join(root, 'web', 'super-master-policy-ui.js'), 'utf8')],
  ['web/peer-controls-ui.js', fs.readFileSync(path.join(root, 'web', 'peer-controls-ui.js'), 'utf8')],
  ['web/favorites.js', fs.readFileSync(path.join(root, 'web', 'favorites.js'), 'utf8')],
  ['web/lazy-loader.js', fs.readFileSync(path.join(root, 'web', 'lazy-loader.js'), 'utf8')],
  ['web/code-highlight.js', fs.readFileSync(path.join(root, 'web', 'code-highlight.js'), 'utf8')],
  ['web/direct-history.js', fs.readFileSync(path.join(root, 'web', 'direct-history.js'), 'utf8')],
  ['web/cloud-agent-selectors.js', fs.readFileSync(path.join(root, 'web', 'cloud-agent-selectors.js'), 'utf8')],
  ['web/cloud-agent-ui.js', fs.readFileSync(path.join(root, 'web', 'cloud-agent-ui.js'), 'utf8')],
  ['web/host-switcher.js', fs.readFileSync(path.join(root, 'web', 'host-switcher.js'), 'utf8')],
  ['web/pwa.js', fs.readFileSync(path.join(root, 'web', 'pwa.js'), 'utf8')],
  ['web/sw.js', fs.readFileSync(path.join(root, 'web', 'sw.js'), 'utf8')],
  ['web/theme-init.js', fs.readFileSync(path.join(root, 'web', 'theme-init.js'), 'utf8')],
  ['web/preview-sandbox.js', fs.readFileSync(path.join(root, 'web', 'preview-sandbox.js'), 'utf8')],
  ['web/office-zip-reader.js', fs.readFileSync(path.join(root, 'web', 'office-zip-reader.js'), 'utf8')],
  ['web/document-preview.js', fs.readFileSync(path.join(root, 'web', 'document-preview.js'), 'utf8')],
  ['web/device-route-diagnostic.js', fs.readFileSync(path.join(root, 'web', 'device-route-diagnostic.js'), 'utf8')],
  ['web/thread-ledger.js', fs.readFileSync(path.join(root, 'web', 'thread-ledger.js'), 'utf8')],
  ['web/phone-alert-gate.js', fs.readFileSync(path.join(root, 'web', 'phone-alert-gate.js'), 'utf8')],
  ['web/integrations-media-card.js', fs.readFileSync(path.join(root, 'web', 'integrations-media-card.js'), 'utf8')],
  ['web/integrations-smart-home-card.js', fs.readFileSync(path.join(root, 'web', 'integrations-smart-home-card.js'), 'utf8')],
  ['web/integrations-ui.js', fs.readFileSync(path.join(root, 'web', 'integrations-ui.js'), 'utf8')],
  ['web/today-view.js', fs.readFileSync(path.join(root, 'web', 'today-view.js'), 'utf8')],
  ...(gameRoomJs !== null ? [['web/game-room.js', gameRoomJs]] : []),
  ...(mcpSettingsJs !== null ? [['web/mcp-settings.js', mcpSettingsJs]] : []),
  ['web/i18n.js', i18nJs],
  ['web/branding.js', brandingJs],
  ['web/qr.js', qrJs],
  ['web/queue-manager.js', queueJs],
  ['web/queue-collapse.js', fs.readFileSync(path.join(root, 'web', 'queue-collapse.js'), 'utf8')],
  ['web/azure-auth.js', azureJs],
  ['web/copilot-auth.js', copilotAuthJs],
  ['web/embed.js', embedJs],
  ['web/decision-inbox.js', inboxJs],
]) {
  try { new vm.Script(src, { filename: name }); }
  catch (err) { errors.push(`Syntax error in ${name}: ${err.message}`); }
  if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src)) {
    errors.push(`${name}: forbidden DOM HTML sink (innerHTML/outerHTML/insertAdjacentHTML) found.`);
  }
}
const favoritesJs = fs.readFileSync(path.join(root, 'web', 'favorites.js'), 'utf8');
const favoritesCss = fs.readFileSync(path.join(root, 'web', 'favorites.css'), 'utf8');
const cloudAgentUiJs = fs.readFileSync(path.join(root, 'web', 'cloud-agent-ui.js'), 'utf8');
const cloudAgentUiCss = fs.readFileSync(path.join(root, 'web', 'cloud-agent-ui.css'), 'utf8');
const hostSwitcherJs = fs.readFileSync(path.join(root, 'web', 'host-switcher.js'), 'utf8');
const hostSwitcherCss = fs.readFileSync(path.join(root, 'web', 'host-switcher.css'), 'utf8');
const todayViewJs = fs.readFileSync(path.join(root, 'web', 'today-view.js'), 'utf8');
const todayViewCss = fs.readFileSync(path.join(root, 'web', 'today-view.css'), 'utf8');
if (/\bsetAttribute\s*\(\s*['"](?:style|on[a-z]+)['"]/i.test(azureJs + copilotAuthJs + inboxJs + projectsJs + favoritesJs + cloudAgentUiJs + hostSwitcherJs + todayViewJs + (gameRoomJs || '') + (mcpSettingsJs || ''))) {
  errors.push('Web modules: inline styles and event attributes are forbidden.');
}
if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /\s(?:style|on\w+)\s*=\s*["']/i.test(html)) {
  errors.push('web/index.html: inline scripts, event handlers and style attributes are forbidden by CSP.');
}

// 3. Mobile cache-busting for the shared main/embed entry point.
try {
  const cache = verifyCacheBusting({ repoRoot: root });
  console.log(`[verify-web-mobile] Clean source URLs and deploy-time hashes verified for ${cache.checkedAssets.length} local assets.`);
} catch (error) {
  errors.push(error.message);
}
for (const retired of ['embed.html', 'embed-app.js', 'embed.css']) {
  assert.equal(fs.existsSync(path.join(root, 'web', retired)), false, `${retired}: do not restore a second chat engine.`);
}

// 4. Mobile responsive block invariants (@media (max-width: 768px))
const mobileIdx = css.indexOf('@media (max-width: 768px)');
if (mobileIdx < 0) {
  errors.push('web/styles.css: missing @media (max-width: 768px) mobile responsive rules.');
} else {
  const mobileCss = css.slice(mobileIdx);
  for (const requiredSelector of ['.topbar', '.composer-box', '.composer-toolbar', '.composer-model-select']) {
    if (!mobileCss.includes(requiredSelector)) {
      errors.push(`web/styles.css (@media max-width: 768px): missing mobile layout rule for ${requiredSelector}.`);
    }
  }
  if (!/\.composer-box\s+textarea[\s\S]{0,160}font-size:\s*16px/.test(mobileCss)) {
    errors.push('web/styles.css (@media max-width: 768px): .composer-box textarea must set font-size: 16px to prevent iOS Safari zoom.');
  }
  if (!/\.room-member-textarea[\s\S]{0,120}font-size:\s*16px/.test(mobileCss)) {
    errors.push('web/styles.css (@media max-width: 768px): .room-member-textarea must set font-size: 16px to prevent iOS Safari zoom.');
  }
  if (!/\.composer-toolbar[\s\S]{0,160}flex-wrap:\s*wrap/.test(mobileCss)) {
    errors.push('web/styles.css (@media max-width: 768px): .composer-toolbar must allow flex-wrap: wrap so streaming + Steer + Queue + Stop never overlap on 360px phones.');
  }
  if (!/\.composer-model-select\s*\{[^}]*max-width:\s*[^;}]+;/.test(mobileCss)) {
    errors.push('web/styles.css (@media max-width: 768px): .composer-model-select must limit long model names so the action controls can wrap safely.');
  }
}

// Chat-flow notices must use the same centered content column as ordinary messages.
for (const selector of [
  '.msg-row',
  '.sm-verification-notice-row',
  '.dispatch-activity-row',
  '.sm-order-links',
  '.dispatch-notice-row',
  '.system-event-row',
]) {
  const rule = css.slice(css.indexOf(`${selector} {`)).split('}')[0];
  for (const required of [
    /(?:^|[;{])\s*width:\s*100%\s*;/,
    /max-width:\s*760px\s*;/,
    /min-width:\s*0\s*;/,
    /(?:^|[;{])\s*margin:\s*(?:0|\d+px)\s+auto\s*;/,
  ]) {
    if (!required.test(rule)) {
      errors.push(`web/styles.css: ${selector} must preserve the centered 760px message column (${required}).`);
    }
  }
}
for (const selector of ['.sm-reply-card.sm-verification-card', '.dispatch-activity', '.activity-trace']) {
  const rule = css.slice(css.indexOf(`${selector} {`)).split('}')[0];
  if (!/(?:^|[;{])\s*width:\s*100%\s*;/.test(rule) || !/max-width:\s*100%\s*;/.test(rule)) {
    errors.push(`web/styles.css: ${selector} must fill its message column without a narrower width cap.`);
  }
}
assert.match(css.slice(css.indexOf('.activity-trace {')).split('}')[0],
  /box-sizing:\s*border-box\s*;/, 'Execution traces must include padding and borders in their full width.');

// Desktop actions and touch sheets share descriptors; only CSS selects visibility.
{
  const touchCss = css.slice(css.indexOf('@media (max-width: 768px), (hover: none)'));
  if (!/\.msg-action-btn\.msg-action-more\s*\{[^}]*display:\s*none/.test(css)
    || !/\.msg-action-btn\.msg-action-secondary\s*\{[^}]*display:\s*none/.test(touchCss)
    || !/\.msg-action-btn\.msg-action-more\s*\{[^}]*display:\s*inline-flex/.test(touchCss)
    || !/for \(const item of secondaryItems\)[\s\S]{0,500}secondaryBtn\.addEventListener\('click', item\.onSelect\)/.test(appJs)) {
    errors.push('Message actions must share secondary callbacks and use CSS-only desktop/touch visibility.');
  }
}

// Favorites rows keep only open, new-chat (+), and star actions without the redundant three-dot drawer.
if (/\bfavorite-more\b|\bfavorite-details\b/.test(favoritesJs) || /\bfavorite-more\b|\bfavorite-details\b/.test(favoritesCss)) {
  errors.push('web/favorites.js and web/favorites.css must not render the removed .favorite-more button or .favorite-details drawer.');
}

// 5. Undefined CSS custom property check (catches typos like var(--ok))
{
  const definedVars = new Set();
  for (const m of css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedVars.add(m[1]);
  }
  const documentPreviewCss = fs.readFileSync(path.join(root, 'web', 'document-preview.css'), 'utf8');
  const routeDiagnosticCss = fs.readFileSync(path.join(root, 'web', 'device-route-diagnostic.css'), 'utf8');
  const integrationsUiCss = fs.readFileSync(path.join(root, 'web', 'integrations-ui.css'), 'utf8');
  const workspaceShellCss = fs.readFileSync(path.join(root, 'web', 'workspace-shell.css'), 'utf8');
  for (const [cssName, cssSrc] of [...styleEntries, ['web/favorites.css', favoritesCss], ['web/host-switcher.css', hostSwitcherCss], ['web/cloud-agent-ui.css', cloudAgentUiCss], ['web/today-view.css', todayViewCss], ['web/document-preview.css', documentPreviewCss], ['web/device-route-diagnostic.css', routeDiagnosticCss], ['web/integrations-ui.css', integrationsUiCss], ['web/workspace-shell.css', workspaceShellCss]]) {
    for (const m of cssSrc.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)) {
      if (!definedVars.has(m[1])) {
        errors.push(`${cssName}: undefined CSS custom property ${m[1]} referenced.`);
      }
    }
  }
}

// 6. Undefined bare helper call check in web/app.js, web/game-room.js, web/mcp-settings.js
// (catches ReferenceError typos like buildSingleStreamRow / refreshHosts / missed cross-module refs)
{
  const stripJsLiteralsAndComments = (src) => {
    let out = '';
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      const next = src[i + 1];
      if (ch === '/' && next === '/') {
        while (i < src.length && src[i] !== '\n') i++;
        out += '\n';
      } else if (ch === '/' && next === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
        i++;
        out += ' ';
      } else if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch;
        out += quote;
        i++;
        while (i < src.length) {
          if (src[i] === '\\') { i += 2; continue; }
          if (quote === '`' && src[i] === '$' && src[i + 1] === '{') {
            out += '${';
            i += 2;
            let depth = 1;
            while (i < src.length && depth > 0) {
              if (src[i] === '{') depth++;
              else if (src[i] === '}') depth--;
              if (depth > 0) out += src[i];
              i++;
            }
            out += '}';
            continue;
          }
          if (src[i] === quote || (quote !== '`' && src[i] === '\n')) break;
          i++;
        }
        out += quote;
      } else {
        out += ch;
      }
    }
    return out;
  };
  const builtinDeclared = [
    'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'void', 'delete', 'new', 'super', 'import', 'await',
    'function', 'async', 'class', 'throw', 'case', 'in', 'of',
    'Array', 'Boolean', 'Date', 'Error', 'Map', 'Math', 'Number', 'Object', 'Promise', 'RegExp', 'Set', 'String', 'Symbol', 'URL', 'URLSearchParams', 'Uint8Array', 'Int32Array', 'Float64Array', 'JSON', 'Intl', 'WeakMap', 'WeakSet', 'AbortController', 'Blob', 'File', 'FileReader', 'FormData', 'Headers', 'Request', 'Response', 'Event', 'CustomEvent', 'WebSocket', 'Worker', 'Audio', 'Image', 'Option', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'DOMParser', 'TextEncoder', 'TextDecoder',
    'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
    'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'atob', 'btoa',
    'alert', 'confirm', 'prompt', 'open', 'close', 'print', 'focus', 'blur', 'scrollTo', 'scrollBy', 'getComputedStyle', 'matchMedia', 'structuredClone',
    'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage', 'console', 'crypto', 'performance', 'screen', 'SpeechSynthesisUtterance',
  ];
  const extractedWebModules = [
    'attachments-preview.js',
    'markdown-render.js',
    'admin-console.js',
    'work-orders-ui.js',
    'work-order-detail.js',
    'work-order-dispatch.js',
    'room-members-ui.js',
    'host-update-ui.js',
    'sidebar-reorder.js',
    'message-actions-ui.js', 'pwa-tts.js', 'pwa-tts-ui.js',
    'super-master-policy-ui.js',
    'peer-controls-ui.js',
  ].map((name) => [`web/${name}`, fs.readFileSync(path.join(root, 'web', name), 'utf8')]);
  for (const [fileName, fileSrc] of [
    ['web/app.js', appJs],
    ...extractedWebModules,
    ...(gameRoomJs !== null ? [['web/game-room.js', gameRoomJs]] : []),
    ...(mcpSettingsJs !== null ? [['web/mcp-settings.js', mcpSettingsJs]] : []),
  ]) {
    const stripped = stripJsLiteralsAndComments(fileSrc);
    const declared = new Set(builtinDeclared);
    for (const src of [fileSrc, stripped]) {
      for (const m of src.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g)) declared.add(m[1]);
      for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/g)) declared.add(m[1]);
      for (const m of src.matchAll(/(?:const|let|var)\s+\{([^}]+)\}\s*=/g)) {
        for (const part of m[1].split(',')) {
          const id = part.split(':').pop().split('=')[0].trim().replace(/^\.\.\./, '');
          if (/^[A-Za-z_$][\w$]*$/.test(id)) declared.add(id);
        }
      }
      for (const m of src.matchAll(/(?:const|let|var)\s+\[([^\]]+)\]\s*=/g)) {
        for (const part of m[1].split(',')) {
          const id = part.split('=')[0].trim().replace(/^\.\.\./, '');
          if (/^[A-Za-z_$][\w$]*$/.test(id)) declared.add(id);
        }
      }
      for (const m of src.matchAll(/\(([^()]{1,120})\)\s*(?:=>|\{)/g)) {
        for (const part of m[1].split(',')) {
          const id = part.replace(/[\{\}\[\]]/g, '').split(':').pop().split('=')[0].trim().replace(/^\.\.\./, '');
          if (/^[A-Za-z_$][\w$]*$/.test(id)) declared.add(id);
        }
      }
      for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*)\s*=>/g)) declared.add(m[1]);
    }

    const missingCalls = new Set();
    for (const m of stripped.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
      const name = m[1];
      if (declared.has(name)) continue;
      const before = stripped.slice(Math.max(0, m.index - 24), m.index);
      if (/(?:function|class|new|get|set)\s+$/.test(before)) continue;
      missingCalls.add(name);
    }
    for (const name of missingCalls) {
      errors.push(`${fileName}: call to undefined identifier ${name}() (possible ReferenceError typo).`);
    }
  }
}

// Exercise the real composer entry point without bootstrapping authenticated browser services.
{
  const start = appJs.indexOf('  const SKIP_FOLDER_SEGMENTS =');
  const end = appJs.indexOf('  async function bootstrap()', start);
  assert.ok(start >= 0 && end > start, 'Attachment staging functions must be available');
  const requests = [];
  const uploads = [];
  let releaseUploads;
  const uploadGate = new Promise((resolve) => { releaseUploads = resolve; });
  const context = vm.createContext({
    File,
    state: { pendingAttachments: [] },
    renderPendingAttachments() {},
    alert(message) { assert.fail(message); },
    async api(route, options) {
      assert.equal(route, '/api/attachments/presign');
      const request = JSON.parse(options.body);
      requests.push(request);
      return { ...request, uploadUrl: 'https://upload.invalid/', mode: 'sas' };
    },
    async fetch(url, options) {
      uploads.push(options.body);
      await uploadGate;
      return { ok: true };
    },
  });
  vm.runInContext(appJs.slice(start, end), context);
  const screenshot = (content, name = 'image.png') => new File([content], name, { type: 'image/png', lastModified: 123 });
  const firstBatch = context.handleSelectedFiles([screenshot('first'), screenshot('second')]);
  const secondPaste = context.handleSelectedFiles([screenshot('third', 'IMAGE.PNG')]);
  assert.deepEqual(Array.from(context.state.pendingAttachments, (att) => att.filename), [
    'image.png', 'image-2.png', 'IMAGE-3.PNG',
  ]);
  releaseUploads();
  await Promise.all([firstBatch, secondPaste]);
  assert.deepEqual(requests.map((request) => request.filename).sort(), ['IMAGE-3.PNG', 'image-2.png', 'image.png']);
  const byName = new Map(uploads.map((file) => [file.name, file]));
  for (const [name, content] of [['image.png', 'first'], ['image-2.png', 'second'], ['IMAGE-3.PNG', 'third']]) {
    assert.equal(await byName.get(name).text(), content);
    assert.equal(byName.get(name).type, 'image/png');
    assert.equal(byName.get(name).lastModified, 123);
  }
  const folderFile = (relativePath) => {
    const file = screenshot('folder', relativePath.split('/').pop());
    Object.defineProperty(file, 'webkitRelativePath', { value: relativePath });
    return file;
  };
  const before = requests.length;
  await context.handleSelectedFiles([
    folderFile('docs/report.pdf'), folderFile('docs/REPORT.PDF'), folderFile('other/report.pdf'),
    folderFile('docs/README'), folderFile('docs/README'),
    folderFile('docs/bundle.tar.gz'), folderFile('docs/bundle.tar.gz'),
  ], { isFolder: true });
  assert.deepEqual(requests.slice(before).map((request) => request.relativePath), [
    'docs/report.pdf', 'docs/REPORT-2.PDF', 'other/report.pdf',
    'docs/README', 'docs/README-2', 'docs/bundle.tar.gz', 'docs/bundle.tar-2.gz',
  ]);
  assert.equal(requests[before + 1].filename, 'REPORT-2.PDF');
  console.log('[verify-web-mobile] Attachment staging: concurrent batches, case conflicts, binary metadata and folder paths verified.');
}

// Real five-level rendering is the gate: CSS arithmetic alone misses flex/grid
// min-content sizing, transparent action slots, scrollbars, and touch overrides.
if (!staticOnly) {
  const layouts = await measureSidebarLayout({ html, css: baseCss, appJs, i18nJs, brandingJs, queueJs, gameRoomJs, mcpSettingsJs, azureJs, inboxJs,
    replyProvenanceViewports: [360, 390, 1280],
    artifactDir: process.env.WEB_QA_ARTIFACT_DIR, verifyAzurePage: verifyAzureUi,
    verifyInboxPage: verifyDecisionInboxUi,
    verifyExperiencePage: verifyExperienceUi,
    verifyHandoverPage: async (evaluate, viewport) => {
      if (viewport === 360 || viewport > 1000) await verifyLiveTurnProgress(evaluate, viewport);
      await verifyVoiceprintUi(evaluate, viewport);
      await verifySuperMasterUi(evaluate, viewport);
      await verifySuperMasterWorkOrderLinks(evaluate, viewport);
    },
    verifyDispatchOwnershipPage: verifyDispatchOwnershipUi,
    verifyQueuePage: verifyQueueUi, verifyPage: async (evaluate) => {
    await evaluate(`(() => {
      const { state, renderSessions, findActiveSessionLocation } = layoutFixture;
      const check = (condition, message) => { if (!condition) throw new Error(message); };
      const count = (selector) => document.querySelectorAll(selector).length;
      const resetFolds = (expandedSection = 'machines') => {
        state.collapsedMachines.clear();
        state.collapsedAgents.clear();
        state.machinesSectionCollapsed = expandedSection !== 'machines';
        state.roomsCollapsed = expandedSection !== 'rooms';
        state.gameRoomsCollapsed = expandedSection !== 'games';
        state.workspaceExpandPref = { 'host-0:repo': true, 'host-0:__web_loose__': true };
      };
      state.sessions.push({
        sessionId: 'sm', hostId: 'host-0', workspaceId: 'repo',
        dshSessionId: 'native-0', isSuperMaster: true, title: 'Super Master',
      });
      for (const adapterType of ['dsh', 'copilot-cli']) {
        state.hosts[0].adapterType = adapterType;
        for (const [mode, sessionId] of [
          ['super-master', 'sm'], ['room', 'room'],
          ['single', 'host-0-linked'], ['single', 'host-0-web'], ['single', 'host-0-loose'],
          ['game', 'sm'], ['game', 'room'], ['game', 'host-0-linked'], ['game', 'host-0-loose'],
        ]) {
          resetFolds(mode === 'room' ? 'rooms' : (mode === 'game' ? 'games' : 'machines'));
          state.activeSessionId = sessionId;
          state.selectedHostId = 'host-0';
          Object.assign(state.gameRoom, {
            active: mode === 'game', view: 'lobby', activeGameType: 'undercover',
          });
          renderSessions();
          const label = adapterType + '/' + mode + '/' + sessionId;
          const leaf = { 'super-master': '.sm-entry-btn', game: '.game-entity-main',
            room: '.room-list .tree-session-row', single: '.machines-section .tree-session-row' }[mode];
          check(count('.session-list [aria-current="true"]') === 1 && count(leaf + '[aria-current="true"]') === 1,
            label + ': only the active destination is current');
          check(!count('.machines-section :is(.machine-group,.agent-header,.workspace-header).active'),
            label + ': ancestors are not selected');
          const loc = findActiveSessionLocation();
          if (mode === 'game' || mode === 'super-master') {
            check(loc === null, label + ': no ordinary session location');
            // A collapsed workspace used to turn this click into revealActiveSession.
            resetFolds('machines');
            state.workspaceExpandPref['host-0:repo'] = false;
            renderSessions();
            document.querySelector('.agent-toggle').click();
            check(state.collapsedAgents.has('host-0'), label + ': Agent must collapse normally');
            check(state.workspaceExpandPref['host-0:repo'] === false, label + ': no forced workspace reveal');
            document.querySelector('.agent-toggle').click();
            check(!state.collapsedAgents.has('host-0'), label + ': Agent must expand normally');
            check(state.workspaceExpandPref['host-0:repo'] === false, label + ': preserve workspace fold');
            document.querySelector('.machine-toggle').click();
            check(document.querySelector('.machine-toggle').getAttribute('aria-expanded') === 'false',
              label + ': machine must collapse');
            document.querySelector('.machine-toggle').click();
            check(document.querySelector('.machine-toggle').getAttribute('aria-expanded') === 'true',
              label + ': machine must expand');
          } else if (mode === 'room') {
            check(loc && loc.isRoom && !loc.hostId, label + ': room location');
          } else {
            check(loc && loc.hostId === 'host-0' && !loc.isRoom, label + ': ordinary session location');
          }
        }
      }
      state.gameRoom.active = false;
      resetFolds('machines');
      // Verify two-stage collapse button + single-expand accordion + collapsed ancestor highlight.
      state.activeSessionId = 'host-0-linked';
      state.selectedHostId = 'host-0';
      renderSessions();
      const foldBtn = document.getElementById('sidebar-fold-all-btn');
      check(foldBtn && foldBtn.dataset.foldMode === 'collapse-others', 'two-stage fold: starts in collapse-others');
      foldBtn.click();
      check(state.roomsCollapsed === true && state.gameRoomsCollapsed === true && state.machinesSectionCollapsed === false,
        'two-stage fold: 1st click collapses other sections while keeping active Machines expanded');
      check(state.workspaceExpandPref['host-0:repo'] === true && state.workspaceExpandPref['host-0:__web_loose__'] === false,
        'two-stage fold: 1st click keeps active workspace expanded and collapses sibling workspace');
      check(foldBtn.dataset.foldMode === 'collapse-all', 'two-stage fold: transitions to collapse-all');
      foldBtn.click();
      check(state.machinesSectionCollapsed === true, 'two-stage fold: 2nd click collapses active section too');
      check(count('.machines-section.collapsed.has-collapsed-active') === 1
        && count('.machines-section.collapsed.has-collapsed-active .sidebar-active-dot') === 1,
        'collapsed-active highlight: collapsed Machines section shows active ancestor indicator');
      check(!count('.machines-section :is(.machine-group,.agent-header,.workspace-header).active'),
        'collapsed-active highlight: never sets .active on ancestors');
      check(foldBtn.dataset.foldMode === 'expand-all', 'two-stage fold: transitions to expand-all');
      foldBtn.click();
      check(state.machinesSectionCollapsed === false && state.roomsCollapsed === true && state.gameRoomsCollapsed === true
        && count('.sidebar-section-title-wrap[aria-expanded="true"]') === 1
        && count('.has-collapsed-active') === 0,
        'two-stage fold: 3rd click expands only active section under single-expand accordion and clears collapsed-active highlight');
      // Super Master skips collapse-others and goes straight to collapse-all.
      state.activeSessionId = 'sm';
      renderSessions();
      check(foldBtn.dataset.foldMode === 'collapse-all', 'two-stage fold: Super Master goes directly to collapse-all');
      resetFolds('machines');
    })()`);
    console.log('[verify-web-mobile] Sidebar active exclusivity: Super Master/game/room/single, both adapters, stale selections and fold clicks verified.');
    await verifyLiveTurnTimers(evaluate);
    await verifyEmbedMode(evaluate, appJs, queueJs, i18nJs, timelineJs, brandingJs);
    await evaluate(`(async () => {
      const frame = document.createElement('iframe');
      frame.style.border = '0';
      frame.style.width = '390px';
      frame.style.height = '900px';
      await new Promise((resolve) => {
        frame.addEventListener('load', resolve, { once: true });
        document.body.appendChild(frame);
      });
      try {
        const win = frame.contentWindow;
        win.eval(${JSON.stringify(embedJs)});
        const check = (condition, message) => { if (!condition) throw new Error(message); };
        const init = (options = {}) => {
          const controller = win.WebAgentHubEmbed.init({
            hubUrl: 'https://hub.example.com', siteId: 'example-portal', ...options,
          });
          const fab = win.document.querySelector('[data-wah-embed-root]').lastElementChild;
          return { controller, fab };
        };
        check(init().fab.style.bottom === '20px', 'embed: default mobile bottom');
        check(init({ fabBottom: '2rem' }).fab.style.bottom === '2rem', 'embed: mobile inherits desktop');
        for (const value of ['32px', '2rem', '3vh', '4dvh', '0',
          'calc(68px + 20px + env(safe-area-inset-bottom, 0px))',
          'env(safe-area-inset-bottom)', 'env(safe-area-inset-bottom, 0px)']) {
          const expected = win.document.createElement('div');
          expected.style.bottom = value;
          check(init({ mobileFabBottom: value }).fab.style.bottom === expected.style.bottom,
            'embed: accepted length ' + value);
        }
        for (const value of ['', null, 88, {}, 'auto', '20', 'red', '20px; color:red',
          '20px\\n', '20px\\r', 'url(https://example.com)', 'expression(alert(1))',
          'var(--offset)', 'calc(20px +)', 'calc(20px + env(safe-area-inset-bottom)) 1px',
          'env(unknown)', 'env(safe-area-inset-bottom, url(x))', '20px/**/']) {
          check(init({ fabBottom: value }).fab.style.bottom === '20px', 'embed: invalid desktop length');
          check(init({ fabBottom: '2rem', mobileFabBottom: value }).fab.style.bottom === '20px',
            'embed: invalid mobile length must not inherit desktop');
        }
        const { controller, fab } = init({
          fabBottom: '24px', mobileFabBottom: 'calc(68px + 20px)',
        });
        for (const width of [360, 390, 768, 769, 1280, 390]) {
          frame.style.width = width + 'px';
          await new Promise((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
          check(win.innerWidth === width, 'embed: expected fixture width ' + width + ', got ' + win.innerWidth);
          check(win.getComputedStyle(fab).bottom === (width <= 768 ? '88px' : '24px'),
            'embed: responsive bottom at ' + width);
          if (width <= 768) {
            const rect = fab.getBoundingClientRect();
            check(rect.bottom <= win.innerHeight - 68 && rect.left >= 0 && rect.right <= width,
              'embed: launcher clears 68px tabbar without horizontal overflow');
          }
        }
        controller.destroy();
        const fallback = init({ hubUrl: location.origin });
        const root = win.document.querySelector('[data-wah-embed-root]');
        const drawer = root.querySelector('aside');
        const bar = drawer.firstElementChild;
        const child = drawer.querySelector('iframe');
        const loaded = new Promise((resolve) => child.addEventListener('load', resolve, { once: true }));
        fallback.controller.open();
        await loaded;
        check(bar.style.display === 'flex', 'embed: fallback close remains before ready');
        bar.querySelector('button').click();
        check(drawer.style.display === 'none', 'embed: fallback closes without ready');
        fallback.controller.open();
        win.dispatchEvent(new win.MessageEvent('message', {
          origin: 'https://evil.invalid', source: child.contentWindow, data: { type: 'wah:ready' },
        }));
        check(bar.style.display === 'flex', 'embed: forged ready must not hide fallback');
        win.dispatchEvent(new win.MessageEvent('message', {
          origin: location.origin, source: child.contentWindow, data: { type: 'wah:ready' },
        }));
        check(bar.style.display === 'none', 'embed: ready removes duplicate host chrome');
        win.dispatchEvent(new win.MessageEvent('message', {
          origin: location.origin, source: child.contentWindow, data: { type: 'wah:loading' },
        }));
        check(bar.style.display === 'flex', 'embed: retry restores fallback close bar');
        win.dispatchEvent(new win.MessageEvent('message', {
          origin: location.origin, source: child.contentWindow, data: { type: 'wah:ready' },
        }));
        win.dispatchEvent(new win.MessageEvent('message', {
          origin: location.origin, source: child.contentWindow, data: { type: 'wah:close' },
        }));
        check(drawer.style.display === 'none', 'embed: iframe close controls drawer');
        fallback.controller.open();
        win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
        check(drawer.style.display === 'none', 'embed: Escape closes drawer');
        fallback.controller.open();
        root.firstElementChild.click();
        check(drawer.style.display === 'none', 'embed: mobile backdrop closes drawer');
        fallback.controller.destroy();
        frame.style.width = '1280px';
        await new Promise((resolve) => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
        check(init().fab.style.bottom === '20px', 'embed: default desktop bottom');
        init({ mobileFabBottom: '88px' }).controller.destroy();
        win.dispatchEvent(new win.Event('resize'));
        check(!win.document.querySelector('[data-wah-embed-root]'), 'embed: destroy cleans up');
      } finally {
        frame.remove();
      }
    })()`);
    console.log('[verify-web-mobile] Embed FAB: safe lengths, defaults, invalid input, 360/390/768/769/1280px resizing and tabbar clearance verified.');
  } });
  for (const layout of layouts) {
    const label = `${layout.viewport}px viewport / ${layout.sidebar}px sidebar`;
    const minimum = layout.sidebar < 280 ? 90 : 110;
    assert.ok(Math.min(...layout.widths) >= minimum, `${label}: Session titles must retain >= ${minimum}px (${layout.widths}).`);
    assert.equal(layout.hoverWidth, layout.widths[0], `${label}: hover must not shrink title.`);
    assert.equal(layout.focusWidth, layout.widths[0], `${label}: keyboard focus must not shrink title.`);
    assert.equal(layout.overflow, false, `${label}: nested sidebar must not overflow horizontally.`);
    assert.deepEqual(layout.sectionDividers, [1, 0, 0, 0, 0], `${label}: only the pinned entry has a divider.`);
    assert.equal(layout.offlineDivider, 'dashed', `${label}: disconnected agents remain visually separate.`);
    assert.equal(layout.noTopGuides, true, `${label}: first-level lists must not draw a vertical guide.`);
    assert.equal(layout.nestedGuides, true, `${label}: expanded nested groups must retain their vertical guides.`);
    assert.equal(layout.singleExpandAccordion, true, `${label}: single-expand accordion must keep at most one top-level section expanded.`);
    assert.equal(layout.sidebarVisible, true, `${label}: measure an open, visible sidebar.`);
    assert.equal(layout.topTrailingDisclosures, true, `${label}: top-level section rows must place chevron on the trailing edge.`);
    assert.equal(layout.leadingDisclosures, true, `${label}: nested tree toggles must begin with a chevron SVG.`);
    for (const coordinates of [layout.topIcons, layout.topLabels]) {
      assert.equal(coordinates.length, 6, `${label}: all member-visible top-level entries (Chief, sections, Integrations) must render.`);
      assert.ok(Math.max(...coordinates) - Math.min(...coordinates) <= 2, `${label}: top-level axes must align within 2px (${coordinates}).`);
    }
    assert.ok(layout.wsCounts.length >= 2, `${label}: measure both regular and Web chats workspace counts.`);
    assert.ok(Math.max(...layout.wsCounts) - Math.min(...layout.wsCounts) <= 2, `${label}: workspace counts (including Web chats) must align within 2px (${layout.wsCounts}).`);
    if (layout.wideSingleRow) {
      assert.ok(layout.wideSingleRow.rowHeight <= 34, `${label} wide 340px: desktop session rows must stay compact single-row (${layout.wideSingleRow.rowHeight}px).`);
      assert.ok(layout.wideSingleRow.titleWidth >= 110, `${label} wide 340px: title must retain >= 110px (${layout.wideSingleRow.titleWidth}px).`);
      assert.equal(layout.wideSingleRow.clearOfTitle, true, `${label} wide 340px: actions must not cover title.`);
    }
    if (layout.narrowDesktop) {
      assert.ok(layout.narrowDesktop.titleWidth >= 110, `${label} narrow desktop 768px: title must retain >= 110px (${layout.narrowDesktop.titleWidth}px).`);
      assert.equal(layout.narrowDesktop.clearOfTitle, true, `${label} narrow desktop 768px: actions must not cover title.`);
    }
    assert.equal(layout.tooltips, true, `${label}: Agent, workspace, Session and room titles need full tooltips.`);
    assert.equal(layout.idleActions, layout.touch ? '1' : '0', `${label}: touch actions must not depend on hover.`);
    assert.equal(layout.hoverActions, '1', `${label}: hover actions must be visible.`);
    assert.equal(layout.focusActions, '1', `${label}: keyboard actions must be visible.`);
    assert.ok(layout.widths.length >= 8, `${label}: exercise both adapters, linked/native/web-only/loose Sessions.`);
    for (const { idle, hover, focus } of layout.interactions) {
      for (const interaction of [hover, focus]) {
        assert.equal(interaction.width, idle.width, `${label}: every Session/room title must remain stable.`);
        assert.equal(interaction.actions, '1', `${label}: every action group must reveal on hover/focus.`);
        assert.equal(interaction.metadata, 'hidden', `${label}: actions must replace metadata.`);
        assert.equal(interaction.clearOfTitle, true, `${label}: overlay/fade must not cover the title.`);
      }
    }
    for (const { label: rowLabel, state, count, star, mobile, idle, hover, focus } of layout.actionRows) {
      const transparent = 'rgba(0, 0, 0, 0)';
      const selected = state === 'current' || state === 'wrapper-active';
      for (const [interaction, row] of Object.entries({ idle, hover, focus })) {
        const context = `${rowLabel} ${interaction}`;
        assert.equal(row.count, count, `${context}: exercise the expected action count.`);
        assert.equal(row.marked, selected, `${context}: keep the selection stripe only on selected rows.`);
        if (selected) assert.notEqual(row.itemBackground, transparent, `${context}: selected rows must retain their tint.`);
        assert.equal(row.hasStar, star, `${context}: measure the actual star layout.`);
        assert.equal(row.actionsVisible, mobile || interaction !== 'idle', `${context}: action visibility.`);
        if (mobile) {
          assert.deepEqual([row.actionBackground, row.fadeBackground, row.actionImage, row.fadeImage],
            [transparent, transparent, 'none', 'none'], `${context}: touch actions and fade must not paint a backdrop.`);
          assert.ok(row.fitsButtons, `${context}: action group must fit its buttons.`);
          assert.deepEqual([row.clearOfTitle, row.starClear, row.starAlignedWithActions], [true, true, true],
            `${context}: actions and star must sit clear of the title and align with each other.`);
          if (state === 'narrow') {
            assert.ok(!row.singleRow && row.fallbackSpaced, `${context}: narrow fallback must have breathing room above and below.`);
          } else {
            assert.ok(row.singleRow && row.rowHeight >= 42 && row.rowHeight <= 44 && row.titleWidth >= 110,
              `${context}: expected a centered ~42px row and >=110px title, measured ${row.rowHeight}px / ${row.titleWidth}px.`);
          }
        } else if (row.actionsVisible) {
          assert.equal(row.rowBackground, transparent, `${context}: the wrapper must own the painted backdrop.`);
          assert.notEqual(row.itemBackground, transparent, `${context}: expected a painted hover/focus surface.`);
          assert.equal(row.actionBackground, row.itemBackground, `${context}: action backdrop must match the painted row.`);
          assert.equal(row.actionImage, 'none', `${context}: no second backdrop layer over the row color.`);
          assert.equal(row.fadeImage, `linear-gradient(to right, ${transparent}, ${row.itemBackground})`,
            `${context}: the fade must end at the painted row color.`);
        }
      }
    }
    for (const target of layout.actionTargets) {
      assert.ok(target.width >= (layout.touch ? 30 : 24) && target.height >= (layout.touch ? 32 : 24), `${label}: action target too small.`);
    }
    for (const chatState of layout.chatStates) {
      assert.equal(chatState.overlap, false, `${label} ${chatState.mode}: controls must not overlap.`);
      assert.equal(chatState.overflow, false, `${label} ${chatState.mode}: no horizontal overflow.`);
      assert.equal(chatState.messagesOverflowX, 'hidden', `${label} ${chatState.mode}: #messages must lock overflow-x: hidden.`);
      assert.equal(chatState.messagesTouchAction, 'pan-y pinch-zoom', `${label} ${chatState.mode}: #messages must lock touch-action: pan-y pinch-zoom.`);
      assert.equal(chatState.pendingChipFits, true, `${label} ${chatState.mode}: long .pending-chip filename must stay single-line inside container.`);
      assert.equal(chatState.textareaAbove, true, `${label} ${chatState.mode}: textarea stays above toolbar.`);
      if (layout.touch) assert.equal(chatState.textareaFont, '16px', `${label}: mobile textarea must prevent iOS zoom.`);
      assert.equal(chatState.steerVisible, chatState.mode === 'streaming', `${label}: exercise streaming Steer.`);
      assert.equal(chatState.stopVisible, chatState.mode === 'streaming', `${label}: exercise streaming Stop.`);
      assert.equal(chatState.sendRightOfStop, true, `${label}: send button must stay to the right of stop button.`);
      assert.equal(chatState.watchVisible, chatState.mode === 'readonly', `${label}: exercise watch banner.`);
      assert.equal(chatState.approvalVisible, chatState.mode === 'approval', `${label}: exercise approval banner.`);
    }
    console.log(`[verify-web-mobile] Sidebar ${label}: title >= ${Math.min(...layout.widths).toFixed(1)}px, hover/focus stable, aligned, no overflow.`);
  }
}

if (errors.length > 0) {
  console.error('[verify-web-mobile] FAILED:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(staticOnly
  ? '[verify-web-mobile] OK: static invariants verified (real viewport probes not run).'
  : '[verify-web-mobile] OK: syntax, CSP, cache-busting, mobile 360px invariants, and CSS tokens all verified.');

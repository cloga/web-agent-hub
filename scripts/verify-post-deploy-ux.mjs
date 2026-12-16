#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBrowser } from './ux-probe/browser.mjs';
import { inspectPage } from './ux-probe/inspect-page.mjs';
import { serveLocalSite, renderLocalState } from './ux-probe/local-site.mjs';
import { fullCommit, verifyLiveDeployment } from './live-deployment.mjs';

export { launchBrowser };
const viewports = [{ width: 390, height: 844 }, { width: 1280, height: 800 }];
const safeUrl = (value) => { const url = new URL(value); return `${url.origin}${url.pathname}`; };
const message = (value) => String(value).slice(0, 400);

export function observeRuntime(page, findings, getState = () => 'live') {
  const add = (code, text, details = {}) => findings.push({
    category: 'runtime', code, severity: 'error', state: getState(), message: message(text), details,
  });
  page.on('console', (event) => {
    // No blanket console/network ignores: browser warnings are not console.error.
    if (event.type() === 'error') add('console-error', event.text());
  });
  page.on('pageerror', (error) => add('page-error', error.message));
  page.on('response', (response) => {
    if (response.status() >= 500) add('http-server-error', `HTTP ${response.status()}`, { url: safeUrl(response.url()) });
    else if (response.status() >= 400 && ['script', 'stylesheet', 'image', 'font', 'document'].includes(response.request().resourceType())) {
      add('asset-load-error', `Resource HTTP ${response.status()}`, { url: safeUrl(response.url()) });
    }
  });
  page.on('requestfailed', (request) => {
    if (request.failure()?.errorText === 'net::ERR_ABORTED' && request.isNavigationRequest()) return;
    add('request-failed', request.failure()?.errorText || 'Request failed', { url: safeUrl(request.url()) });
  });
}

async function waitForLayout(page, timeoutMs) {
  await page.evaluate(async (timeout) => {
    const settled = async () => {
      for (;;) {
        // Read after the frame's other callbacks, including work queued by animationend.
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0))));
        const finite = document.getAnimations().filter((animation) =>
          (animation.pending || ['running', 'paused'].includes(animation.playState)) &&
          Number.isFinite(animation.effect?.getComputedTiming().endTime));
        if (!finite.length) return;
        await Promise.allSettled(finite.map((animation) => animation.finished));
      }
    };
    let deadline;
    try {
      await Promise.race([
        settled(),
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Layout did not settle before the deadline.')), timeout);
        }),
      ]);
    } finally { clearTimeout(deadline); }
  }, Math.min(timeoutMs, 600));
}

export async function runProbe({ url, browser, readySelector, timeoutMs = 15000, screenshotDir, settleMs } = {}) {
  let local, ownedBrowser;
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), mode: url ? 'live' : 'local',
    target: url ? safeUrl(url) : 'local web/', status: 'fail', viewports: [],
    limitations: ['Heuristic contrast, not WCAG certification: normal text 4.5:1; large text and active controls 3:1.',
      'Images, gradients, group opacity, filters and blending require visual review; unverified samples are counted.',
      url ? 'Unauthenticated public UI only; authenticated chat states are covered by local regression fixtures.'
        : 'Real HTML/CSS/renderers with a local-only bootstrap seam; no host or authenticated remote API calls.'] };
  try {
    if (!url) { local = await serveLocalSite(); url = local.url; }
    if (!browser) browser = ownedBrowser = await launchBrowser();
    if (screenshotDir) await fs.mkdir(screenshotDir, { recursive: true });
    const inspectViewport = async (viewport) => {
      const result = { ...viewport, findings: [], snapshots: [] };
      report.viewports.push(result);
      const context = await browser.newContext({ viewport, isMobile: viewport.width === 390,
        hasTouch: viewport.width === 390, serviceWorkers: 'block' });
      let state = local ? 'login' : 'live';
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);
        observeRuntime(page, result.findings, () => state);
        if (local) {
          await page.route('**/*', (route) => {
            const requested = new URL(route.request().url());
            if (requested.origin === new URL(url).origin || ['data:', 'blob:'].includes(requested.protocol)) return route.continue();
            result.findings.push({ category: 'runtime', code: 'unexpected-external-request', severity: 'error',
              state, message: 'Local fixture attempted an external request.', details: { url: safeUrl(requested.href) } });
            return route.abort();
          });
        }
        await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
        await page.locator(readySelector || '#login-view:not(.hidden), #app-view:not(.hidden)').first()
          .waitFor({ state: 'visible', timeout: timeoutMs });
        await page.evaluate(() => document.fonts.ready);
        for (state of local ? ['login', 'idle', 'streaming', 'readonly', 'approval', 'sidebar', 'modal'] : ['live']) {
          if (local) {
            await page.evaluate(renderLocalState, state);
            const required = { idle: '#prompt-input', streaming: '#steer-btn', readonly: '#readonly-watch-banner',
              approval: '#approval-banner' }[state];
            if (required) await page.locator(required).waitFor({ state: 'visible' });
            if (state === 'sidebar' && viewport.width === 390) {
              await page.locator('#menu-btn').click();
              await page.locator('.sidebar.open').waitFor();
            }
            if (state === 'modal') {
              await page.evaluate(() => document.querySelector('.sidebar').classList.add('open'));
              await page.locator('#devices-btn').click();
              await page.locator('#admin-modal:not(.hidden)').waitFor();
            }
          }
          if (local || settleMs !== undefined) await waitForLayout(page, timeoutMs);
          // Keep the conservative deferred-error window for live deployments.
          const settle = settleMs ?? (local ? 0 : 350);
          if (settle) await page.waitForTimeout(settle);
          const snapshot = await page.evaluate(inspectPage);
          if ((!readySelector && !snapshot.metrics.controls) || !snapshot.metrics.textSamples) {
            throw new Error('Empty UI coverage: expected visible controls and measurable text.');
          }
          result.findings.push(...snapshot.findings.map((item) => ({ ...item, state })));
          result.snapshots.push({ state, metrics: snapshot.metrics });
          if (screenshotDir) {
            const name = `${viewport.width}-${state}.png`;
            await page.screenshot({ path: path.join(screenshotDir, name), fullPage: true });
            result.snapshots.at(-1).screenshot = name;
          }
          if (local && state === 'modal') {
            await page.locator('#admin-modal-close').click();
            await page.locator('#admin-modal.hidden').waitFor({ state: 'hidden' });
          }
        }
      } catch (error) {
        result.findings.push({ category: 'runtime', code: 'page-not-ready', severity: 'error', state, message: message(error.message) });
      } finally { await context.close(); }
    };
    if (local || settleMs !== undefined) {
      const results = await Promise.allSettled(viewports.map(inspectViewport));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } else {
      for (const viewport of viewports) await inspectViewport(viewport);
    }
    if (local?.unexpected.length) {
      report.viewports[0].findings.push(...local.unexpected.map((text) => ({
        category: 'runtime', code: 'fixture-request-error', severity: 'error', state: 'local', message: message(text),
      })));
    }
    const coverageComplete = report.viewports.length === viewports.length;
    const hasErrors = report.viewports.some(({ findings }) => findings.some(({ severity }) => severity === 'error'));
    if (coverageComplete && !hasErrors) report.status = 'pass';
  } catch (error) {
    report.fatalError = message(error.message);
  } finally {
    await ownedBrowser?.close();
    await local?.close();
  }
  return report;
}

export function markdownReport(report) {
  const escape = (s) => String(s).replace(/[|`\r\n<>]/g, ' ');
  const lines = [`# Post-deploy UX probe: ${report.status.toUpperCase()}`, '',
    `Mode: **${report.mode}** | Target: ${escape(report.target)} | ${report.generatedAt}`, '',
    '| Viewport | States | Errors | Warnings | Contrast unverified |', '| --- | ---: | ---: | ---: | ---: |'];
  for (const item of report.viewports) {
    lines.push(`| ${item.width} x ${item.height} | ${item.snapshots.length} | ${item.findings.filter((f) => f.severity === 'error').length} | ${item.findings.filter((f) => f.severity === 'warning').length} | ${item.snapshots.reduce((n, s) => n + s.metrics.contrastUnverified, 0)} |`);
  }
  if (report.fatalError) lines.push('', `**Fatal:** ${escape(report.fatalError)}`);
  const findings = report.viewports.flatMap((v) => v.findings.map((f) =>
    `- **${f.severity}** ${v.width}px / ${escape(f.state)} / ${f.code} ${escape(f.selector || '')}: ${escape(f.message)}`));
  if (findings.length) lines.push('', ...findings);
  lines.push('', '## Coverage limits', ...report.limitations.map((text) => `- ${text}`), '');
  return lines.join('\n');
}

async function writeReport(file, content) {
  await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await fs.writeFile(file, content);
}

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: 'string' }, 'json-out': { type: 'string' }, 'md-out': { type: 'string' },
    'screenshot-dir': { type: 'string' }, 'readiness-attempts': { type: 'string', default: '4' },
    'deployed-commit': { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/verify-post-deploy-ux.mjs [--url https://hub.example.com] [--deployed-commit sha] [--json-out report.json] [--md-out report.md] [--screenshot-dir dir] [--readiness-attempts 4]');
    return;
  }
  const attempts = Number(values['readiness-attempts']);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new Error('readiness-attempts must be between 1 and 10');
  if (values.url && !['http:', 'https:'].includes(new URL(values.url).protocol)) throw new Error('url must be HTTP(S)');
  const commit = values['deployed-commit']?.toLowerCase();
  if (commit !== undefined && (!values.url || !fullCommit(commit))) throw new Error('deployed-commit requires a live url and a full SHA.');
  const readiness = [];
  if (values.url) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetch(values.url, { signal: AbortSignal.timeout(15000), cache: 'no-store' });
        readiness.push({ attempt, status: response.status });
        await response.body?.cancel();
        if (response.ok) break;
      } catch (error) { readiness.push({ attempt, error: message(error.message) }); }
      if (attempt < attempts) await delay(3000);
    }
  }
  // Retry readiness only, never discard browser findings to turn a bad deployment green.
  if (commit) await verifyLiveDeployment(values.url, commit);
  const report = await runProbe({ url: values.url, screenshotDir: values['screenshot-dir'] });
  if (commit) {
    await verifyLiveDeployment(values.url, commit);
    report.deployedCommit = commit;
  }
  report.readiness = readiness;
  if (values.url && !readiness.some(({ status }) => status >= 200 && status < 300)) report.status = 'fail';
  if (values['json-out']) await writeReport(values['json-out'], `${JSON.stringify(report, null, 2)}\n`);
  const md = markdownReport(report);
  if (values['md-out']) await writeReport(values['md-out'], md);
  console.log(md);
  if (report.status !== 'pass') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`[post-deploy-ux] ${error.message}`); process.exitCode = 1; });
}

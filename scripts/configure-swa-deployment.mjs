import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const WEB_ROOT = fileURLToPath(new URL('../web/', import.meta.url));
const ASSET_ORIGIN = 'https://local.invalid';

export function readWebAssetReferences(html) {
  const references = [];
  // Scan entry-point tags and their attributes without reserializing the HTML.
  for (const tag of html.matchAll(/<!--[\s\S]*?-->|<([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/dgi)) {
    const element = tag[1]?.toLowerCase();
    if (element !== 'link' && element !== 'script') continue;
    const attributes = new Map();
    for (const attribute of tag[2].matchAll(/(?:^|\s)([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/dg)) {
      const key = attribute[1].toLowerCase();
      if (attributes.has(key)) continue;
      const valueIndex = [2, 3, 4].find((index) => attribute[index] !== undefined);
      attributes.set(key, valueIndex === undefined ? { value: '' } : {
        value: attribute[valueIndex],
        range: attribute.indices[valueIndex],
        unquoted: valueIndex === 4,
      });
    }
    const stylesheet = element === 'link';
    const relTokens = attributes.get('rel')?.value.toLowerCase().split(/\s+/) || [];
    if (stylesheet && !relTokens.includes('stylesheet') && !relTokens.includes('x-lazy-stylesheet')) continue;
    const attribute = attributes.get(stylesheet ? 'href' : 'src');
    const value = attribute?.value.trim();
    if (!value || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(value)) continue;
    const url = new URL(value.replaceAll('&amp;', '&'), ASSET_ORIGIN);
    if (url.origin !== ASSET_ORIGIN) continue;
    const asset = decodeURIComponent(url.pathname.slice(1));
    if (!asset.toLowerCase().endsWith(stylesheet ? '.css' : '.js')) continue;
    if (/[\\:\0]/.test(asset) || asset.split('/').some((part) => part === '..' || !part)) {
      throw new Error(`web/index.html: invalid local asset path ${value}`);
    }
    const offset = tag.indices[2][0];
    references.push({
      asset, url, start: offset + attribute.range[0], end: offset + attribute.range[1], unquoted: attribute.unquoted,
    });
  }
  return references;
}

export function stampWebAssetHashes(html, readAsset = (asset) => readFileSync(join(WEB_ROOT, asset))) {
  const hashes = new Map();
  let stamped = '';
  let offset = 0;
  for (const { asset, url, start, end, unquoted } of readWebAssetReferences(html)) {
    if (!hashes.has(asset)) {
      try {
        hashes.set(asset, createHash('sha256').update(readAsset(asset)).digest('hex').slice(0, 12));
      } catch (error) {
        throw new Error(`web/index.html: cannot hash web/${asset}: ${error.message}`, { cause: error });
      }
    }
    url.searchParams.delete('v');
    const query = new URLSearchParams([['v', hashes.get(asset)], ...url.searchParams]);
    const value = `${url.pathname}?${query}${url.hash}`.replaceAll('&', '&amp;').replaceAll("'", '%27');
    stamped += html.slice(offset, start) + (unquoted ? `"${value}"` : value);
    offset = end;
  }
  return stamped + html.slice(offset);
}

function httpsOrigin(value, variable) {
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(value)) {
    throw new Error(`${variable} must contain explicit HTTPS origins, without wildcards or paths.`);
  }
  try {
    return new URL(value).origin;
  } catch {
    throw new Error(`${variable} contains an invalid HTTPS origin.`);
  }
}

function origins(value, variable) {
  let values;
  try {
    values = JSON.parse(value);
  } catch {
    throw new Error(`${variable} must be a non-empty JSON array of HTTPS origins.`);
  }
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`${variable} must be a non-empty JSON array of HTTPS origins.`);
  }
  return [...new Set(values.map((origin) => httpsOrigin(origin, variable)))];
}

const name = 'Content-Security-Policy';
const deployUrl = 'HUB_DEPLOY_URL';
const connectOrigins = 'HUB_DEPLOY_CONNECT_ORIGINS_JSON';
const frameAncestors = 'HUB_DEPLOY_FRAME_ANCESTORS_JSON';

function appendOrigins(headers, directive, extra) {
  const parts = headers[name].split(';').map((part) => part.trim());
  const idx = parts.findIndex((part) => part.startsWith(`${directive} `));
  if (idx === -1) throw new Error(`Missing ${directive} in baseline CSP.`);
  parts[idx] = [...new Set([...parts[idx].split(' '), ...extra])].join(' ');
  headers[name] = parts.join('; ');
}

export function configureDeployment(baseline, env) {
  const missing = [deployUrl, connectOrigins, frameAncestors].filter((key) => !env[key]?.trim());
  if (missing.length) throw new Error(`Missing required deployment variables: ${missing.join(', ')}.`);
  const url = httpsOrigin(env[deployUrl], deployUrl);
  const connect = origins(env[connectOrigins], connectOrigins);
  const ancestors = origins(env[frameAncestors], frameAncestors);
  const config = structuredClone(baseline);
  appendOrigins(config.globalHeaders, 'connect-src', connect);
  for (const path of ['/embed', '/embed.html']) {
    const { headers } = config.routes.find((route) => route.route === path);
    appendOrigins(headers, 'connect-src', connect);
    appendOrigins(headers, 'frame-ancestors', ancestors);
  }
  return { config, url };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, 'html-out': { type: 'string' }, 'html-only': { type: 'boolean' } },
  });
  if (values['html-only'] && values.out !== undefined) {
    throw new Error('--html-only does not generate a config file; do not combine it with --out.');
  }
  const configPath = join(WEB_ROOT, 'staticwebapp.config.json');
  const indexPath = join(WEB_ROOT, 'index.html');
  const htmlOut = values['html-out'] ?? (values.out === undefined ? indexPath : undefined);
  const deployment = values['html-only'] ? null : configureDeployment(
    JSON.parse(readFileSync(configPath, 'utf8')), process.env,
  );
  const html = htmlOut === undefined ? undefined : stampWebAssetHashes(readFileSync(indexPath, 'utf8'));
  if (deployment) writeFileSync(values.out ?? configPath, `${JSON.stringify(deployment.config, null, 2)}\n`);
  if (htmlOut !== undefined) writeFileSync(htmlOut, html);
  if (deployment?.url === 'https://ai.cloga.cc' && values.out === undefined) {
    const root = resolve(WEB_ROOT, '..');
    const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const [{ buildDshPluginBundle }, { buildCopilotWorkerBundle }] = await Promise.all([
      import('../adapters/dsh-plugin/scripts/build-release.mjs'),
      import('../adapters/copilot-worker/src/releaseBundle.mjs'),
    ]);
    const bundles = [
      ['dsh', buildDshPluginBundle({ repoRoot: root })],
      ['copilot-cli', buildCopilotWorkerBundle(root)],
    ];
    const versions = Object.fromEntries(bundles.map(([adapter, { version }]) => [adapter, version]));
    const adapterDigests = Object.fromEntries(bundles.map(([adapter, { sha256 }]) => [adapter, sha256]));
    if (!/^(?!0{40}$)[a-f0-9]{40}$/.test(sha) ||
      Object.values(versions).some((version) => typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version))) {
      throw new Error('Cannot stamp production API: checkout SHA or adapter package versions are invalid.');
    }
    writeFileSync(join(root, 'api', 'production-release.json'), `${JSON.stringify({ sha, versions, adapterDigests })}\n`);
  }
  if (deployment && process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `url=${deployment.url}\n`, { flag: 'a' });
  }
}

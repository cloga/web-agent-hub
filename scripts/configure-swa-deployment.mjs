import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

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
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const configPath = new URL('../web/staticwebapp.config.json', import.meta.url);
  const baseline = JSON.parse(readFileSync(configPath, 'utf8'));
  const { config, url } = configureDeployment(baseline, process.env);
  writeFileSync(values.out ?? configPath, `${JSON.stringify(config, null, 2)}\n`);
  if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `url=${url}\n`, { flag: 'a' });
}

'use strict';

const ADO_HOST = 'dev.azure.com';
const MODERN_SSH = 'ssh.dev.azure.com';
const LEGACY_SSH = 'vs-ssh.visualstudio.com';
const ORG = '[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?';
const LEGACY_HOST = new RegExp(`^(${ORG})\\.visualstudio\\.com$`, 'i');
const ADO_PR_URL = /^(https:\/\/(?:dev\.azure\.com\/[^/]+\/|[a-z\d-]+\.visualstudio\.com\/(?:DefaultCollection\/)?)[^/]+\/_git\/[^/]+)\/pullrequest\/([1-9]\d*)$/i;
const SAFE_ORG = new RegExp(`^${ORG}$`, 'i');
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const MAX_ADO_INPUT = 1024;

function isAdoGitHost(host) {
  if (typeof host !== 'string') return false;
  host = host.toLowerCase();
  return host === ADO_HOST || host === MODERN_SSH || Boolean(LEGACY_HOST.test(host));
}

function readName(raw, { stripGit = false } = {}) {
  let name;
  try { name = decodeURIComponent(raw); } catch { return ''; }
  if (stripGit) name = name.replace(/\.git$/i, '');
  if (!/^[a-z0-9_][a-z0-9_. -]{0,63}$/i.test(name)
    || /[. ]$|\.\./.test(name) || (stripGit && /\.git$/i.test(name))) return '';
  return name.replace(/ /g, '%20');
}

// Match the raw path before URL parsing can remove dot segments or translate backslashes.
function parseAdoGitRepo(value) {
  if (typeof value !== 'string' || value.length > MAX_ADO_INPUT || CONTROL.test(value)) return null;
  const raw = value.trim();
  const canonical = /^(dev\.azure\.com)\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(raw);
  const https = /^https:\/\/(?:([a-z0-9][a-z0-9._-]{0,99})@)?([a-z0-9.-]+)\/(.+)$/i.exec(raw);
  const ssh = /^(ssh:\/\/)?([a-z0-9-]+)@(ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)([:/])v3\/([^/]+)\/([^/]+)\/([^/]+)$/i.exec(raw);
  let host, org, project, repo, url, legacyCollection;
  if (canonical) {
    [, host, org, project, repo] = canonical;
    host = ADO_HOST;
  } else if (https) {
    const [, username, hostname, pathname] = https;
    if (username?.includes('..')) return null;
    host = hostname.toLowerCase();
    const parts = pathname.replace(/\/$/, '').split('/');
    const legacy = LEGACY_HOST.exec(host);
    if (host === ADO_HOST) org = parts.shift();
    else if (legacy && host !== LEGACY_SSH) {
      org = legacy[1];
      if (parts.length === 4 && /^defaultcollection$/i.test(parts[0])) legacyCollection = parts.shift();
    } else return null;
    if (parts.length !== 3 || parts[1].toLowerCase() !== '_git') return null;
    [project, , repo] = parts;
  } else if (ssh) {
    const [, scheme, username, hostname, separator, owner, rawProject, rawRepo] = ssh;
    if (separator !== (scheme ? '/' : ':')) return null;
    host = hostname.toLowerCase();
    org = owner;
    project = rawProject;
    repo = rawRepo;
    if (username.toLowerCase() !== (host === MODERN_SSH ? 'git' : org.toLowerCase())) return null;
  } else return null;

  if (!SAFE_ORG.test(org || '')) return null;
  project = readName(project);
  const name = readName(repo, { stripGit: true });
  if (!project || !name) return null;
  if (ssh) {
    const [, scheme, username] = ssh;
    url = scheme ? `ssh://${username}@${host}/v3/${org}/${project}/${name}`
      : `${username}@${host}:v3/${org}/${project}/${name}`;
  } else {
    const prefix = host === ADO_HOST ? `${org}/` : legacyCollection ? `${legacyCollection}/` : '';
    url = `https://${host}/${prefix}${project}/_git/${name}`;
  }
  return { repo: `${ADO_HOST}/${org}/${project}/${name}`.toLowerCase(), url, host, owner: org, name };
}

function parseAdoPrUrl(url) {
  if (typeof url !== 'string' || /[\x00-\x20\x7f]/.test(url)) return null;
  const match = ADO_PR_URL.exec(url);
  if (!match) return null;
  const repository = parseAdoGitRepo(match[1]);
  const prNumber = Number(match[2]);
  // PR URLs use the actual repository name, not a clone URL with a .git suffix.
  if (!repository || !Number.isSafeInteger(prNumber) || match[1].toLowerCase() !== repository.url.toLowerCase()) return null;
  return { provider: 'ado', repo: repository.repo, prNumber, prUrl: `${repository.url}/pullrequest/${prNumber}` };
}

module.exports = { ADO_HOST, isAdoGitHost, parseAdoGitRepo, parseAdoPrUrl };

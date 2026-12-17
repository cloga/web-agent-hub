'use strict';

const REPO_CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const GITHUB_ADDRESS = /^(https:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)?([a-z0-9][a-z0-9-]{0,38})\/(\*|[a-z0-9._-]{1,104})\/?$/i;

function parseGithubRepo(value, wildcard = false) {
  if (typeof value !== 'string' || value.length > 1024 || REPO_CONTROL.test(value)) return null;
  const input = value.trim();
  // Match the raw address: URL parsers can erase dot segments, tabs and empty query delimiters.
  const match = GITHUB_ADDRESS.exec(input);
  if (!match) return null;
  const [, prefix = '', owner, rawName] = match;
  if (rawName === '*') {
    return wildcard && !prefix && !input.endsWith('/') ? { repo: `${owner.toLowerCase()}/*` } : null;
  }
  const name = rawName.replace(/\.git$/i, '');
  if (!name || name.length > 100 || name === '.' || name.includes('..') || /\.git$/i.test(name)) return null;
  const transport = /^ssh:/i.test(prefix) ? 'ssh://git@github.com/'
    : /^git@/i.test(prefix) ? 'git@github.com:' : 'https://github.com/';
  return { repo: `${owner}/${name}`.toLowerCase(), url: `${transport}${owner}/${name}.git` };
}

function normalizeGithubRepo(value, wildcard = false) {
  return parseGithubRepo(value, wildcard)?.repo || '';
}

module.exports = { REPO_CONTROL, parseGithubRepo, normalizeGithubRepo };

'use strict';

const { parseAdoGitRepo } = require('./adoGit.cjs');
const { normalizeRepo } = require('./githubAuth');

const ADO_PR_URL = /^(https:\/\/(?:dev\.azure\.com\/[^/]+\/|[a-z\d-]+\.visualstudio\.com\/(?:DefaultCollection\/)?)[^/]+\/_git\/[^/]+)\/pullrequest\/([1-9]\d*)$/i;

function gitProvider(value) {
  const raw = typeof value === 'string' ? value : value?.repo;
  const ado = parseAdoGitRepo(raw);
  return ado ? { provider: 'ado', repo: ado.repo } : { provider: 'github', repo: normalizeRepo(raw) };
}

function workOrderGitProvider(order) {
  return gitProvider(order.configSnapshot?.projectRepo || order.projectRepo);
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

function adoRepoRequiresApproval(repo, env = process.env) {
  const parsed = parseAdoGitRepo(repo);
  if (!parsed || parsed.repo !== repo) return true;
  return !String(env.WAH_ADO_PR_NO_APPROVAL_REPOS || '').split(',').some((entry) => entry.trim().toLowerCase() === repo);
}

module.exports = { gitProvider, workOrderGitProvider, parseAdoPrUrl, adoRepoRequiresApproval };

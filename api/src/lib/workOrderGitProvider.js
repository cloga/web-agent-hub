'use strict';

const { parseAdoGitRepo, parseAdoPrUrl } = require('./adoGit.cjs');
const { normalizeRepo } = require('./githubAuth');

function gitProvider(value) {
  const raw = typeof value === 'string' ? value : value?.repo;
  const ado = parseAdoGitRepo(raw);
  return ado ? { provider: 'ado', repo: ado.repo } : { provider: 'github', repo: normalizeRepo(raw) };
}

function workOrderGitProvider(order) {
  return gitProvider(order.configSnapshot?.projectRepo || order.projectRepo);
}

function adoRepoRequiresApproval(repo, env = process.env) {
  const parsed = parseAdoGitRepo(repo);
  if (!parsed || parsed.repo !== repo) return true;
  return !String(env.WAH_ADO_PR_NO_APPROVAL_REPOS || '').split(',').some((entry) => entry.trim().toLowerCase() === repo);
}

module.exports = { gitProvider, workOrderGitProvider, parseAdoPrUrl, adoRepoRequiresApproval };

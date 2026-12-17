'use strict';

const { normalizeGithubRepo } = require('./githubRepoAddress');

const MAX_LABELS = 16;
const MAX_LABEL_LENGTH = 96;

function validAgentLabel(value, field) {
  if (typeof value !== 'string' || value.length > MAX_LABEL_LENGTH) return false;
  if (/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value)) return true;
  const repo = field === 'mutedDefects' && /^(?:auth:github_unauthorized|git:push_warning):(.+)$/.exec(value)?.[1];
  return Boolean(repo && normalizeGithubRepo(repo) === repo);
}

function validAgentOperations(body) {
  return ['roles', 'mutedDefects'].every((field) => !Object.hasOwn(body, field)
    || (Array.isArray(body[field]) && body[field].length <= MAX_LABELS
      && body[field].every((value) => validAgentLabel(value, field))));
}

function sanitizeAgentLabels(raw, field) {
  return Array.isArray(raw)
    ? [...new Set(raw.filter((value) => validAgentLabel(value, field)))].slice(0, MAX_LABELS) : [];
}

module.exports = { MAX_LABEL_LENGTH, validAgentOperations, sanitizeAgentLabels };

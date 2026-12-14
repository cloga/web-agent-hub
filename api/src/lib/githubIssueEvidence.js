'use strict';

const { normalizeRepo } = require('./githubAuth');

const MAX_EVIDENCE_PRS = 4;
const DEPLOYMENT_LIMIT = 4;
const API = 'https://api.github.com/repos';
const WEB = 'https://github.com';
const commitSha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const date = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const matchesUrl = (value, expected) => typeof value === 'string' && value.toLowerCase() === expected;

function unknownPullRequest(number) {
  return {
    number,
    ci: { status: 'unknown', source: 'github_check_runs' },
    merge: { status: 'unknown', source: 'github_pull_request' },
    deployments: { status: 'unknown', source: 'github_deployments', records: [] },
  };
}

function parseIssueRef(input) {
  const match = typeof input === 'string' && input.length <= 170 && /^([^#]+)#([0-9]+)$/.exec(input.trim());
  if (!match) return null;
  const repo = normalizeRepo(match[1]);
  const number = Number(match[2]);
  return repo && Number.isSafeInteger(number) && number > 0 ? { repo, number, key: `${repo}#${number}` } : null;
}

function createGitHubIssueReader(repo) {
  const signal = AbortSignal.timeout(8500);
  const prefix = `${API}/${repo}`;
  const web = `${WEB}/${repo}`;
  async function read(path) {
    try {
      const response = await fetch(`${prefix}${path}`, {
        method: 'GET', redirect: 'manual', signal,
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (response.status === 404 || (response.status >= 300 && response.status < 400)) return { missing: true };
      if (!response.ok) return { unavailable: true };
      return { value: await response.json(), hasNext: /;\s*rel="next"/.test(response.headers.get('link') || '') };
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError || ['AbortError', 'TimeoutError'].includes(error.name)) {
        return { unavailable: true };
      }
      throw error;
    }
  }

  async function getIssue(issue) {
    const url = `${web}/issues/${issue.number}`;
    const { value, unavailable } = await read(`/issues/${issue.number}`);
    if (unavailable) return { unavailable: true };
    if (!value || Object.hasOwn(value, 'pull_request') || value.number !== issue.number || !matchesUrl(value.html_url, url)) {
      return { missing: true };
    }
    const priorities = new Set((Array.isArray(value.labels) ? value.labels : [])
      .map((label) => typeof label?.name === 'string' ? label.name.trim().toUpperCase() : '')
      .filter((name) => /^P[0-3]$/.test(name)));
    return { issue: {
      ...issue, url,
      state: ['open', 'closed'].includes(value.state) ? value.state : 'unknown',
      priority: { status: priorities.size === 1 ? [...priorities][0] : 'unknown', source: 'github_issue_labels', url },
    } };
  }

  async function getPullRequest(number) {
    const url = `${web}/pull/${number}`;
    const { value, unavailable } = await read(`/pulls/${number}`);
    if (unavailable) return { unavailable: true };
    if (!value || value.number !== number || !matchesUrl(value.html_url, url)
      || normalizeRepo(value.base?.repo?.full_name) !== repo) return { missing: true };
    return { value, url };
  }

  async function checks(sha) {
    const source = 'github_check_runs';
    if (!commitSha(sha)) return { status: 'unknown', source };
    const url = `${web}/commit/${sha}/checks`;
    const { value, hasNext } = await read(`/commits/${sha}/check-runs?per_page=30&filter=latest`);
    const runs = value?.check_runs;
    const complete = Array.isArray(runs) && runs.length > 0 && runs.length === value.total_count && !hasNext;
    let status = 'unknown';
    if (complete && runs.every((run) => typeof run?.status === 'string')) {
      if (runs.some(({ conclusion }) => ['failure', 'timed_out', 'startup_failure', 'action_required', 'cancelled'].includes(conclusion))) {
        status = 'failed';
      } else if (runs.some(({ status: state }) => ['queued', 'in_progress', 'pending', 'requested', 'waiting'].includes(state))) {
        status = 'pending';
      } else if (runs.every(({ status: state, conclusion }) => state === 'completed' && conclusion === 'success')) {
        status = 'passed';
      }
    }
    return { status, source, url, sha };
  }

  const deploymentStates = new Set(['error', 'failure', 'inactive', 'pending', 'success', 'queued', 'in_progress']);
  async function deployments(sha) {
    const source = 'github_deployments';
    if (!commitSha(sha)) return { status: 'unknown', source, records: [] };
    const path = `/deployments?sha=${sha}&per_page=${DEPLOYMENT_LIMIT}`;
    const url = `${prefix}${path}`;
    const { value, hasNext } = await read(path);
    if (!Array.isArray(value) || value.some((row) => row?.sha !== sha || !Number.isSafeInteger(row.id) || row.id <= 0)) {
      return { status: 'unknown', source, url, records: [] };
    }
    if (!value.length && !hasNext) return { status: 'not_observed', source, url, records: [] };
    const unique = new Map(value.slice(0, DEPLOYMENT_LIMIT).map((row) => [row.id, row]));
    const records = await Promise.all([...unique.values()].map(async (row) => {
      const statusPath = `/deployments/${row.id}/statuses`;
      const page = await read(`${statusPath}?per_page=30`);
      const statuses = page.value;
      const latest = !page.hasNext && Array.isArray(statuses) && statuses.every((item) => date(item?.created_at))
        ? [...statuses].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || (b.id || 0) - (a.id || 0))[0] : null;
      const status = deploymentStates.has(latest?.state) ? latest.state : 'unknown';
      return {
        id: row.id, status, sha, url: `${prefix}${statusPath}`,
        environment: typeof row.environment === 'string' ? row.environment.slice(0, 100) : '',
        ...(status !== 'unknown' ? { observedAt: latest.created_at } : {}),
      };
    }));
    return { status: hasNext || records.some((record) => record.status === 'unknown') ? 'unknown' : 'recorded', source, url, records };
  }

  async function pullRequestEvidence(number) {
    const { value, url } = await getPullRequest(number);
    if (!value) return unknownPullRequest(number);
    const merged = value.merged === true && commitSha(value.merge_commit_sha) && date(value.merged_at);
    const merge = {
      status: merged ? 'merged' : value.merged === false ? 'not_merged' : 'unknown',
      source: 'github_pull_request', url,
      ...(merged ? { sha: value.merge_commit_sha, observedAt: value.merged_at } : {}),
    };
    const [ci, deploy] = await Promise.all([checks(value.head?.sha), deployments(merge.sha)]);
    return { number, url, ci, merge, deployments: deploy };
  }

  return { getIssue, getPullRequest, pullRequestEvidence };
}

module.exports = { parseIssueRef, createGitHubIssueReader, unknownPullRequest, MAX_EVIDENCE_PRS };

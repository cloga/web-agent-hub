'use strict';

const { normalizeRepo } = require('./githubAuth');

const API = 'https://api.github.com';
const PAGE_SIZE = 100;
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
const failure = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'cancelled']);

function createPullInventory(repo, fetcher = fetch) {
  if (normalizeRepo(repo) !== repo) throw new Error('Expected a normalized GitHub repository.');
  const prefix = `/repos/${repo}`;
  const query = `state=open&sort=created&direction=asc&per_page=${PAGE_SIZE}`;
  const pullPath = `${prefix}/pulls`;
  const pullUrl = number => `https://github.com/${repo}/pull/${number}`;

  async function get(path, now, signal) {
    try {
      const timeout = AbortSignal.timeout(2500);
      const response = await fetcher(`${API}${path}`, {
        method: 'GET', redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (response.ok && response.status === 200) {
        return { body: await response.json(), link: response.headers.get('link') || '' };
      }
      const retryAfter = response.headers.get('retry-after');
      const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      if (response.status === 429 || (response.status === 403 && (exhausted || retryAfter !== null))) {
        const delay = /^\d+$/.test(retryAfter || '') ? Number(retryAfter) * 1000 : 0;
        return { reason: 'rate_limit', retryAt: Math.max(now + Math.max(delay, 60000), exhausted ? reset || 0 : 0) };
      }
      if (response.status === 403) {
        const body = await response.json().catch(error => {
          if (error instanceof SyntaxError) return null;
          throw error;
        });
        if (/secondary rate limit/i.test(body?.message || '')) return { reason: 'rate_limit', retryAt: now + 60000 };
      }
      if ([401, 403, 404].includes(response.status) || (response.status >= 300 && response.status < 400)) {
        return { reason: 'permission' };
      }
      return { reason: 'github_unavailable' };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SyntaxError) return { reason: 'invalid_response' };
      if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error.name)) {
        return { reason: 'github_unavailable' };
      }
      throw error;
    }
  }

  function pull(row) {
    if (!(Number.isSafeInteger(row?.number) && row.number > 0 && row.state === 'open' && typeof row.draft === 'boolean'
      && typeof row.html_url === 'string' && row.html_url.toLowerCase() === pullUrl(row.number) && isSha(row.head?.sha)
      && normalizeRepo(row.base?.repo?.full_name) === repo && row.base.repo.private === false
    )) return null;
    const priorities = new Set((Array.isArray(row.labels) ? row.labels : [])
      .map(label => String(label?.name || '').trim().toUpperCase()).filter(label => /^P[0-3]$/.test(label)));
    return { number: row.number, draft: row.draft, sha: row.head.sha.toLowerCase(),
      ...(priorities.size === 1 ? { priority: [...priorities][0] } : {}) };
  }

  async function isPublic(now, signal) {
    const data = await get(prefix, now, signal);
    if (data.reason) return data;
    return normalizeRepo(data.body?.full_name) === repo && data.body.private === false && data.body.visibility === 'public'
      ? { public: true } : { reason: 'permission' };
  }

  async function page(number, now, signal) {
    const data = await get(`${pullPath}?${query}${number > 1 ? `&page=${number}` : ''}`, now, signal);
    if (data.reason) return data;
    const pulls = Array.isArray(data.body) && data.body.map(pull);
    if (!pulls || pulls.includes(null)) return { reason: 'invalid_response' };
    const links = [...data.link.matchAll(/<([^>]+)>\s*;\s*rel="next"/gi)];
    if (!links.length && !/rel\s*=\s*"?next/i.test(data.link)) return { pulls, next: null };
    if (links.length !== 1 || !pulls.length) return { reason: 'invalid_response' };
    let url;
    try { url = new URL(links[0][1]); } catch { return { reason: 'invalid_response' }; }
    const params = new URLSearchParams(query);
    params.set('page', String(number + 1));
    if (url.origin !== API || url.username || url.password || url.hash
      || (url.pathname !== pullPath && !/^\/repositories\/\d+\/pulls$/.test(url.pathname))
      || url.searchParams.size !== params.size || [...params].some(([key, value]) => url.searchParams.get(key) !== value)) {
      return { reason: 'invalid_response' };
    }
    // Reconstruct against the authorized slug; never follow a Link to another repository.
    return { pulls, next: number + 1 };
  }

  async function gates(pr, now, signal) {
    const data = await get(`${pullPath}/${pr.number}`, now, signal);
    if (data.reason) return data;
    const current = pull(data.body);
    if (!current || current.number !== pr.number) return { reason: 'inventory_changed' };
    if (current.sha !== pr.sha || current.draft !== pr.draft) return { current };
    const conflict = data.body.mergeable === false ? true : data.body.mergeable === true ? false : null;
    const branchPolicy = 'unknown';
    const checks = await get(`${prefix}/commits/${pr.sha}/check-runs?per_page=100&filter=latest`, now, signal);
    if (checks.reason === 'rate_limit') return { ...checks, sha: pr.sha, conflict, branchPolicy };
    const rows = checks.body?.check_runs;
    const exact = Array.isArray(rows) && rows.every(run => run?.head_sha === pr.sha);
    const complete = exact && rows.length === checks.body.total_count && !/rel="next"/.test(checks.link);
    const checkFailure = exact && rows.some(run => failure.has(run.conclusion));
    const statuses = await get(`${prefix}/commits/${pr.sha}/status?per_page=100`, now, signal);
    const status = statuses.body;
    const exactStatus = status?.sha === pr.sha && normalizeRepo(status.repository?.full_name) === repo
      && status.repository.private === false;
    const statusComplete = exactStatus && Array.isArray(status.statuses) && status.statuses.length === status.total_count
      && !/rel="next"/.test(statuses.link);
    const statusPass = statusComplete && (status.state === 'success' || status.total_count === 0);
    const ci = checkFailure || (exactStatus && status.state === 'failure') ? 'failed'
      : complete && statusPass && (rows.length || status.total_count)
        && rows.every(run => run.status === 'completed' && run.conclusion === 'success') ? 'observed_pass' : 'unknown';
    return { sha: pr.sha, conflict, ci, branchPolicy, ...(statuses.reason === 'rate_limit' ? statuses : {}) };
  }

  return { isPublic, page, gates, pullUrl };
}

module.exports = { createPullInventory, isSha };

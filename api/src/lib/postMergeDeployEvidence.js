'use strict';

const { premergeReadTokenForRepo } = require('./githubAuth');

const SOURCE_REPO = 'cloga/web-agent-hub';
const DEPLOY_REPO = 'cloga/web-agent-hub-deploy';
const DEPLOY_WORKFLOW = 'deploy-swa.yml';
const PRODUCTION_TARGET = 'production-swa';
const PRODUCTION_ORIGIN = 'https://ai.cloga.cc';
const POST_MERGE_DEPLOY_SOURCE = 'post_merge_production';
const WORKER_MANIFEST_PATH = '/releases/copilot-worker/manifest.json';
const DSH_MANIFEST_PATH = '/releases/dsh-plugin/manifest.json';
const RUN_LOOKBACK = 8;
const ACTIVE_RUN_STATES = ['queued', 'in_progress', 'pending', 'requested', 'waiting'];
const ADAPTER_PACKAGES = {
  dsh: 'adapters/dsh-plugin/package.json',
  'copilot-cli': 'adapters/copilot-worker/package.json',
};
const FULL_SHA = /^(?!0{40}$)[a-f0-9]{40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;
const sha = (value) => typeof value === 'string' && FULL_SHA.test(value) ? value : '';
const version = (value) => typeof value === 'string' && VERSION.test(value) ? value : '';
const verifiedReads = new Map();

function repoToken(env, repo) {
  const premergeToken = premergeReadTokenForRepo(repo, env);
  if (premergeToken) return premergeToken;
  try {
    const token = JSON.parse(env.HUB_GITHUB_PATROL_TOKENS_JSON || '{}')?.[repo];
    return typeof token === 'string' ? token.trim() : '';
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    console.warn('[post-merge] Invalid GitHub patrol token configuration.');
    return '';
  }
}

function configuredOrigin(env) {
  const raw = String(env.HUB_PUBLIC_URL || '').trim();
  if (!/^https:\/\/[a-z0-9.-]+\/?$/i.test(raw)) return '';
  return raw.toLowerCase().replace(/\/$/, '');
}

function adapterChanges(files) {
  const changed = new Set();
  for (const file of files) {
    for (const path of [file.filename, file.previous_filename]) {
      if (!path || /(?:^|\/)(?:test|tests|docs)\//.test(path) || /\.md$/i.test(path)) continue;
      if (path.startsWith('adapters/shared/') && path.endsWith('.mjs')) {
        changed.add('dsh');
        changed.add('copilot-cli');
      }
      if (path.startsWith('adapters/dsh-plugin/')) changed.add('dsh');
      if (path.startsWith('adapters/copilot-worker/')) changed.add('copilot-cli');
    }
  }
  return [...changed].sort();
}

function createPostMergeDeployReader({ env = process.env, fetchImpl = globalThis.fetch, signal, nowMs = Date.now() } = {}) {
  const origin = configuredOrigin(env);
  const tokens = new Map();
  const cache = new Map();
  const once = (key, fn) => {
    if (!cache.has(key)) cache.set(key, fn());
    return cache.get(key);
  };
  const immutable = (key, read, verified = Boolean) => once(key, async () => {
    if (verifiedReads.has(key)) return verifiedReads.get(key);
    const value = await read();
    if (verified(value)) {
      if (verifiedReads.size >= 256) verifiedReads.delete(verifiedReads.keys().next().value);
      verifiedReads.set(key, value);
    }
    return value;
  });
  async function request(url, headers) {
    try {
      const timeout = AbortSignal.timeout(2500);
      return await fetchImpl(url, {
        redirect: 'manual', headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (!(error instanceof TypeError) && !['TimeoutError', 'AbortError'].includes(error.name)) throw error;
      return null;
    }
  }
  async function json(response) {
    if (!response?.ok) return null;
    try {
      return await response.json();
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof TypeError)
        && !['AbortError', 'TimeoutError'].includes(error.name)) throw error;
      return null;
    }
  }
  async function github(repo, path, accept = 'application/vnd.github+json') {
    if (!tokens.has(repo)) tokens.set(repo, repoToken(env, repo));
    const token = tokens.get(repo);
    return request(`https://api.github.com/repos/${repo}${path}`, {
      Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}),
    });
  }
  const source = async (path) => json(await github(SOURCE_REPO, path));
  const commit = (ref) => once(`commit:${ref}`, () => source(`/commits/${ref}`));
  const readVersion = (adapter, at) => immutable(`version:${adapter}:${at}`, async () => version((await json(await github(
    SOURCE_REPO, `/contents/${ADAPTER_PACKAGES[adapter]}?ref=${at}`, 'application/vnd.github.raw+json',
  )))?.version));

  async function compare(base, head) {
    if (!sha(base) || !sha(head)) return null;
    if (base === head) return 'identical';
    return immutable(`${base}...${head}`, async () => {
      const comparison = await source(`/compare/${base}...${head}?per_page=1`);
      if (comparison?.base_commit?.sha !== base || !sha(comparison?.merge_base_commit?.sha)) return null;
      if (comparison.status === 'ahead' && comparison.merge_base_commit.sha === base) return 'ahead';
      if (comparison.status === 'behind' && comparison.merge_base_commit.sha === head) return 'behind';
      if (comparison.status === 'diverged') return 'diverged';
      return null;
    });
  }

  async function merge(ref) {
    return immutable(`pr:${ref.prNumber}:${ref.mergeCommitSha}:${ref.headSha}`, async () => {
      const pr = await source(`/pulls/${ref.prNumber}`);
      if (!pr || pr.number !== ref.prNumber || pr.base?.repo?.full_name !== SOURCE_REPO) return { status: 'unknown' };
      if (pr.state !== 'closed' || pr.merged !== true || pr.base?.ref !== 'main'
        || pr.merge_commit_sha !== ref.mergeCommitSha || pr.head?.sha !== ref.headSha
        || !Number.isFinite(Date.parse(pr.merged_at))) return { status: 'outside_main' };
      return { status: 'verified', changedFiles: pr.changed_files };
    }, (value) => value.status === 'verified');
  }

  async function hostTargets(ref, mergeResult) {
    return immutable(`targets:${ref.mergeCommitSha}:${ref.prNumber}`, async () => {
      const count = mergeResult.changedFiles;
      if (!Number.isSafeInteger(count) || count < 0 || count > 3000) return null;
      const files = [];
      const pageSize = 100;
      for (let page = 1; page <= Math.max(1, Math.ceil(count / pageSize)); page += 1) {
        const response = await github(SOURCE_REPO, `/pulls/${ref.prNumber}/files?per_page=${pageSize}&page=${page}`);
        const rows = await json(response);
        if (!Array.isArray(rows) || rows.length !== Math.min(pageSize, count - files.length)
          || /;\s*rel="next"/.test(response.headers?.get('link') || '') !== (files.length + rows.length < count)
          || rows.some((row) => typeof row?.filename !== 'string' || !row.filename
            || (Object.hasOwn(row, 'previous_filename') && typeof row.previous_filename !== 'string')
            || (row.status === 'renamed' && !row.previous_filename))) return null;
        files.push(...rows);
      }
      if (new Set(files.map((file) => file.filename)).size !== count) return null;
      const adapters = adapterChanges(files);
      if (!adapters.length) return {};
      const mergeCommit = await commit(ref.mergeCommitSha);
      const parent = sha(mergeCommit?.parents?.[0]?.sha);
      if (mergeCommit?.sha !== ref.mergeCommitSha || !parent) return null;
      return Object.fromEntries(await Promise.all(adapters.map(async (adapter) => {
        const [target, previous] = await Promise.all([readVersion(adapter, ref.mergeCommitSha), readVersion(adapter, parent)]);
        return [adapter, target ? { version: target, previousVersion: previous } : null];
      })));
    }, (targets) => targets && Object.values(targets).every((target) => target?.previousVersion));
  }

  async function liveManifest(path, format) {
    return once(path, async () => {
      if (!origin) return null;
      const manifestUrl = `${origin}${path}`;
      const response = await request(`${manifestUrl}?observed=${nowMs}`, { Accept: 'application/json', 'Cache-Control': 'no-cache' });
      const manifest = await json(response);
      if (manifest?.format !== format
        || !version(manifest.version) || !/^[0-9a-f]{64}$/.test(manifest.sha256)
        || !/^[a-f0-9]{12,40}$/.test(manifest.commit)) return null;
      // The worker manifest currently stamps a 12-character Git abbreviation.
      const full = sha(manifest.commit) || await immutable(
        `manifest:${manifest.commit}:${manifest.sha256}`, async () => {
          const resolved = sha((await commit(manifest.commit))?.sha);
          return resolved.startsWith(manifest.commit) ? resolved : '';
        },
      );
      if (!full || !full.startsWith(manifest.commit)) return null;
      return { sha: full, version: manifest.version, sha256: manifest.sha256, manifestUrl,
        ...(path === DSH_MANIFEST_PATH ? { minShellVersion: version(manifest.minShellVersion) } : {}) };
    });
  }

  const liveDeployment = () => liveManifest(WORKER_MANIFEST_PATH, 'web-agent-hub-copilot-worker-manifest-v1');

  async function rolloutTarget(adapter, deployed) {
    if (!Object.hasOwn(ADAPTER_PACKAGES, adapter) || !sha(deployed?.sha)) return null;
    const [packageVersion, artifact] = await Promise.all([
      readVersion(adapter, deployed.sha),
      adapter === 'copilot-cli' ? deployed : liveManifest(DSH_MANIFEST_PATH, 'web-agent-hub-dsh-plugin-manifest-v1'),
    ]);
    if (!packageVersion || artifact?.version !== packageVersion || !/^[0-9a-f]{64}$/.test(artifact.sha256)
      || (adapter === 'dsh' && !artifact.minShellVersion)) return null;
    if (!['ahead', 'identical'].includes(await compare(artifact.sha, deployed.sha))) return null;
    return { commitSha: artifact.sha, version: packageVersion, sha256: artifact.sha256,
      ...(artifact.minShellVersion ? { minShellVersion: artifact.minShellVersion } : {}) };
  }

  async function failedUpload(run) {
    return immutable(`failed:${run.id}:${run.run_attempt}`, async () => {
      const runUrl = `https://github.com/${DEPLOY_REPO}/actions/runs/${run.id}/attempts/${run.run_attempt}`;
      const response = await github(DEPLOY_REPO, `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
      const page = await json(response);
      const jobs = page?.jobs;
      if (!Array.isArray(jobs) || page.total_count !== jobs.length || /;\s*rel="next"/.test(response.headers.get('link') || '')) return { status: 'unavailable' };
      if (jobs.some((item) => typeof item?.name !== 'string')) return { status: 'unavailable' };
      const deployJobs = jobs.filter((item) => item.name === 'deploy');
      if (!deployJobs.length) return { status: 'no_failed_upload' };
      const [job] = deployJobs;
      if (deployJobs.length !== 1 || !Number.isSafeInteger(job.id) || job.id < 1 || job.status !== 'completed'
        || !Array.isArray(job.steps) || job.steps.some((step) => typeof step?.name !== 'string')) return { status: 'unavailable' };
      const upload = job.steps.filter((step) => step.name === 'Deploy to Azure Static Web Apps');
      if (!upload.some((step) => ['failure', 'timed_out'].includes(step.conclusion))) return { status: 'no_failed_upload' };
      const resolve = job.steps.filter((step) => step.name === 'Resolve exact public commit');
      const failedAt = Date.parse(upload[0]?.completed_at);
      if (upload.length !== 1 || resolve.length !== 1 || resolve[0].conclusion !== 'success'
        || !(Date.parse(resolve[0].completed_at) <= failedAt) || failedAt > nowMs) return { status: 'unavailable' };
      const receipt = await github(DEPLOY_REPO, `/actions/jobs/${job.id}/logs`);
      let log = receipt;
      if (receipt?.status === 302) {
        const rawLocation = receipt.headers.get('location') || '';
        const location = URL.canParse(rawLocation) ? new URL(rawLocation) : null;
        if (location?.protocol !== 'https:' || location.port || location.username || location.password
          || !/\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(location.hostname)) return { status: 'unavailable' };
        log = await request(location.href);
      }
      if (!log?.ok || !log.body) return { status: 'unavailable' };
      let text = '';
      const decoder = new TextDecoder();
      try {
        let size = 0;
        for await (const chunk of log.body) {
          size += chunk.byteLength;
          if (size > 512 * 1024) return { status: 'unavailable' };
          text += decoder.decode(chunk, { stream: true });
        }
        text += decoder.decode();
      } catch (error) {
        if (!(error instanceof TypeError) && !['AbortError', 'TimeoutError'].includes(error.name)) throw error;
        return { status: 'unavailable' };
      }
      const matches = [...text.matchAll(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) Checked out cloga\/web-agent-hub@([a-f0-9]{40}) with detached HEAD\.\r?$/gm)];
      const observedAt = matches.length === 1 ? Date.parse(matches[0][1]) : NaN;
      const failedSha = observedAt >= Date.parse(resolve[0].started_at) && observedAt < Date.parse(resolve[0].completed_at) + 1000
        && sha(matches[0][2]);
      return failedSha ? { status: 'failed', sha: failedSha, runUrl, failedAt } : { status: 'unavailable' };
    }, (value) => value.status !== 'unavailable');
  }

  async function deployRun() {
    return once('run', async () => {
      if (origin !== PRODUCTION_ORIGIN || !repoToken(env, DEPLOY_REPO)) return { status: 'unavailable' };
      const response = await github(DEPLOY_REPO, `/actions/workflows/${DEPLOY_WORKFLOW}/runs?branch=main&per_page=${RUN_LOOKBACK}`);
      const runs = (await json(response))?.workflow_runs;
      if (!Array.isArray(runs) || runs.length > RUN_LOOKBACK || runs.some((run) =>
        !Number.isSafeInteger(run?.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1
        || run.head_branch !== 'main' || run.path !== `.github/workflows/${DEPLOY_WORKFLOW}`
        || !['schedule', 'workflow_dispatch'].includes(run.event)
        || (!ACTIVE_RUN_STATES.includes(run.status) && (run.status !== 'completed' || !run.conclusion)))
        || new Set(runs.map((run) => run.id)).size !== runs.length) return { status: 'unavailable' };
      const active = runs.some((run) => ACTIVE_RUN_STATES.includes(run.status));
      const attempts = await Promise.all(runs
        .filter((run) => run.status === 'completed' && ['failure', 'timed_out'].includes(run.conclusion)).map(failedUpload));
      const failures = attempts.filter((attempt) => attempt.status === 'failed').sort((a, b) => b.failedAt - a.failedAt);
      return {
        status: active ? 'in_progress' : attempts.some((attempt) => attempt.status === 'unavailable') ? 'unavailable' : 'no_failed_upload',
        failures,
      };
    });
  }

  return { enabled: Boolean(origin), compare, merge, hostTargets, rolloutTarget, liveDeployment, deployRun };
}

module.exports = {
  SOURCE_REPO, DEPLOY_REPO, PRODUCTION_TARGET, PRODUCTION_ORIGIN, POST_MERGE_DEPLOY_SOURCE,
  configuredOrigin, createPostMergeDeployReader, sha, version,
};

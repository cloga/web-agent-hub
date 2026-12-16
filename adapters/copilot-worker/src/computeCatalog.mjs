import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

const MODEL_TTL = 600_000;
const QUOTA_TTL = 90_000;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const rank = (effort) => EFFORTS.indexOf(effort) + 1;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const finite = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const workspaceKey = (value) => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

export function parseComputeProfiles(raw) {
  if (!raw) return [];
  const profiles = JSON.parse(raw);
  const id = /^[a-z0-9][a-z0-9._-]{0,63}$/;
  const repo = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
  if (!Array.isArray(profiles) || profiles.length > 16 || profiles.some((p) =>
    !p || typeof p !== 'object' || typeof p.id !== 'string' || !id.test(p.id) || p.id === 'auto'
    || typeof p.login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(p.login)
    || !finite(p.maxMultiplier) || !Array.isArray(p.grants) || !p.grants.length
    || (p.maxReasoningEffort !== undefined && !rank(p.maxReasoningEffort))
    || p.grants.some((g) => !g || typeof g.memberId !== 'string' || !g.memberId
      || typeof g.workspace !== 'string' || !path.isAbsolute(g.workspace)
      || (g.repo !== null && (typeof g.repo !== 'string' || !repo.test(g.repo)))))) {
    throw new Error('Invalid COPILOT_WORKER_COMPUTE_PROFILES_JSON: profiles require an id, login, maxMultiplier and explicit data grants.');
  }
  if (new Set(profiles.map((p) => p.id)).size !== profiles.length
    || new Set(profiles.map((p) => p.login.toLowerCase())).size !== profiles.length) {
    throw new Error('Compute profile IDs and GitHub logins must be unique.');
  }
  return profiles.map((p) => ({
    id: p.id, login: p.login.toLowerCase(), maxMultiplier: p.maxMultiplier,
    maxReasoningEffort: p.maxReasoningEffort,
    grants: p.grants.map((g) => ({
      memberId: g.memberId, workspace: workspaceKey(g.workspace), repo: g.repo?.toLowerCase() ?? null,
      allowAttachments: g.allowAttachments === true, allowSuperMaster: g.allowSuperMaster === true,
    })),
  }));
}

export function computeConflict(reason, axis, message) {
  return Object.assign(new Error(message), {
    code: 'COPILOT_COMPUTE_CONFLICT', computeConflict: { reason, axis },
    failurePhase: 'pre_start', zeroSideEffect: true,
  });
}

const STATUS_TYPES = { 401: 'authentication', 402: 'quota', 429: 'rate_limit' };
const STRUCTURED_CODES = {
  no_account: 401, ai_credit_soft_cap_exhausted: 402, rate_limited: 429,
  user_model_rate_limited: 429, user_global_rate_limited: 429, user_weekly_rate_limited: 429,
  integration_rate_limited: 429,
};

export function classifyComputeFailure(error) {
  if (!error || error.authRequired?.kind === 'github' || error.authRequired?.kind === 'mcp') return null;
  const data = error.data && typeof error.data === 'object' ? error.data : error;
  const type = data.errorType ?? data.kind;
  if ([data.code, data.errorCode, type, error.code, data.source].some((code) =>
    typeof code === 'string' && /^(?:auth_required|mcp(?:[_.:-]|$))/i.test(code))) return null;
  const status = data.statusCode ?? data.status ?? error.statusCode ?? error.status
    ?? STRUCTURED_CODES[data.errorCode];
  if (!STATUS_TYPES[status] || typeof status !== 'number'
    || (type && type !== STATUS_TYPES[status] && !(status === 402 && type === 'session_limits'))) return null;
  return { status, retryAfterSeconds: finite(data.retryAfterSeconds) ? data.retryAfterSeconds : undefined };
}

function readModels(scoped, listed, selection, protocolVersion) {
  if (!Array.isArray(scoped?.list) || !Array.isArray(listed?.models)
    || (protocolVersion >= 4 && (selection?.ready !== true || !Array.isArray(selection.models)))) {
    throw new Error('Copilot runtime catalog or selection policy is unavailable.');
  }
  const sessionModels = new Map(scoped.list.map((model) => [model?.id, model]));
  const policies = new Map(selection?.models?.map((entry) => [entry.modelId, entry]));
  return listed.models.flatMap((model) => {
    const id = model?.id;
    const sessionModel = sessionModels.get(id);
    if (typeof id !== 'string' || !id || id === 'auto' || !sessionModel || model.utility === true) return [];
    const policy = policies.get(id);
    const efforts = policy?.reasoningEfforts ?? sessionModel.supportedReasoningEfforts ?? model.supportedReasoningEfforts;
    const cost = policy?.multiplier ?? sessionModel.billing?.multiplier ?? model.billing?.multiplier;
    const defaultEffort = policy?.defaultReasoningEffort ?? sessionModel.defaultReasoningEffort ?? model.defaultReasoningEffort;
    return [{
      id, efforts: Array.isArray(efforts) ? EFFORTS.filter((effort) => efforts.includes(effort)) : null,
      defaultEffort: rank(defaultEffort) ? defaultEffort : null,
      multiplier: finite(cost) ? cost : null,
      selectable: ![model.policy, model.policy?.state, sessionModel.policy, sessionModel.policy?.state].includes('disabled')
        && (protocolVersion < 4 || policy?.needsEnablement === false),
    }];
  });
}

function readQuota(result) {
  const raw = result?.quotaSnapshots;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Copilot quota is unavailable.');
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => value && typeof value === 'object').map(([key, value]) => [
    key, {
      remainingPercentage: finite(value.remainingPercentage) && value.remainingPercentage <= 100 ? value.remainingPercentage : null,
      isUnlimitedEntitlement: typeof value.isUnlimitedEntitlement === 'boolean' ? value.isUnlimitedEntitlement : null,
      entitlementRequests: finite(value.entitlementRequests) || value.entitlementRequests === -1 ? value.entitlementRequests : null,
      usedRequests: finite(value.usedRequests) ? value.usedRequests : null,
      usageAllowedWithExhaustedQuota: typeof value.usageAllowedWithExhaustedQuota === 'boolean' ? value.usageAllowedWithExhaustedQuota : null,
      overageAllowedWithExhaustedQuota: typeof value.overageAllowedWithExhaustedQuota === 'boolean' ? value.overageAllowedWithExhaustedQuota : null,
      resetDate: typeof value.resetDate === 'string' && Number.isFinite(Date.parse(value.resetDate)) ? value.resetDate : null,
    },
  ]));
}

function admitsQuota(quota, afterQuotaFailure) {
  const relevant = ['chat', 'premium_interactions'].map((key) => quota?.[key]).filter(Boolean);
  if (relevant.some((q) => q.isUnlimitedEntitlement !== true && q.remainingPercentage === 0)) return false;
  return !afterQuotaFailure || (relevant.length > 0 && relevant.every((q) =>
    q.isUnlimitedEntitlement === true || q.remainingPercentage > 0));
}

export function createComputeCatalog({ profiles, withClient, now = Date.now, logger = console }) {
  const entries = profiles.map((profile) => ({
    profile, cache: null, epoch: '', revision: 0, cooldownUntil: 0, quotaRejected: false,
  }));
  let inFlight;
  let timer;
  let pending = false;
  let stopped = false;

  function invalidate(entry, status) {
    entry.revision++;
    if (!status || status === 401) {
      entry.epoch = randomUUID();
      entry.cache = null;
    } else if (entry.cache) {
      entry.cache = { ...entry.cache, modelsUntil: 0, quotaUntil: 0, quota: null };
    }
    if (!status) {
      entry.cooldownUntil = 0;
      entry.quotaRejected = false;
    }
  }

  async function loadEntry(client, runtime, sdkBuild, signal, accounts, entry, revision) {
    if (entry.revision !== revision) return;
    const { profile } = entry;
    const matches = accounts.filter(({ authInfo, selectionId, token }) =>
      authInfo?.type === 'user' && authInfo.host === 'github.com' && authInfo.login?.toLowerCase() === profile.login
      && typeof selectionId === 'string' && selectionId && typeof token === 'string' && token);
    if (matches.length !== 1) {
      if (entry.cache) invalidate(entry, 401);
      return;
    }
    const { selectionId, token } = matches[0];
    const generation = hash([entry.epoch, selectionId, token]);
    const key = hash([profile.id, generation, sdkBuild, runtime.version, runtime.protocolVersion]);
    if (key !== entry.cache?.key) {
      entry.cache = { key, generation, token, models: null, quota: null, modelsUntil: 0, quotaUntil: 0 };
    }
    const cache = entry.cache;
    const credential = { selectionId };
    const modelTask = async () => {
      if (cache.modelsUntil > now() + QUOTA_TTL) return;
      const session = await client.createSession({
        github: { token }, enableSessionStore: false, enableConfigDiscovery: false,
        availableTools: [], onPermissionRequest: () => ({ kind: 'denied-by-rules' }),
      });
      try {
        const [scoped, listed] = await Promise.all([session.rpc.model.list(), client.rpc.models.list(credential)]);
        const selection = runtime.protocolVersion >= 4 ? await session.rpc.model.getSelectionPolicy() : null;
        if (entry.revision === revision && !signal?.aborted) {
          cache.models = readModels(scoped, listed, selection, runtime.protocolVersion);
          cache.modelsUntil = now() + MODEL_TTL;
        }
      } finally {
        await session.disconnect();
      }
    };
    const quotaTask = async () => {
      if (cache.quotaUntil > now() + 30_000) return;
      const quota = readQuota(await client.rpc.account.getQuota(credential));
      if (entry.revision === revision && !signal?.aborted) {
        cache.quota = quota;
        cache.quotaUntil = now() + QUOTA_TTL;
      }
    };
    const results = await Promise.allSettled([modelTask(), quotaTask()]);
    for (const [index, result] of results.entries()) {
      if (result.status !== 'rejected' || entry.revision !== revision) continue;
      const failure = classifyComputeFailure(result.reason);
      if (failure?.status === 401) invalidate(entry, 401);
      else if (index === 0) { cache.models = null; cache.modelsUntil = 0; }
      else { cache.quota = null; cache.quotaUntil = 0; }
      logger.warn(`[copilot-worker] Compute ${index === 0 ? 'model' : 'quota'} refresh failed for ${profile.id}.`);
    }
  }

  function refresh() {
    if (stopped || !entries.length) return Promise.resolve();
    if (inFlight) return inFlight;
    const revisions = entries.map((entry) => entry.revision);
    inFlight = Promise.resolve().then(() => withClient(async (client, sdkBuild, signal) => {
      const runtime = await client.getStatus();
      if (typeof runtime.version !== 'string' || ![3, 4].includes(runtime.protocolVersion)) {
        throw new Error('Unsupported Copilot compute catalog protocol.');
      }
      const accounts = await client.rpc.account.getAllUsers();
      if (!Array.isArray(accounts)) throw new Error('Copilot account roster is unavailable.');
      for (const [index, entry] of entries.entries()) {
        signal?.throwIfAborted();
        await loadEntry(client, runtime, sdkBuild, signal, accounts, entry, revisions[index]);
      }
    })).catch(() => {
      logger.warn('[copilot-worker] Compute catalog refresh failed; unavailable fields remain unknown.');
    }).finally(() => {
      inFlight = null;
      if (pending) {
        pending = false;
        void refresh();
      }
    });
    return inFlight;
  }

  function refreshNow() {
    if (inFlight) pending = true;
    else void refresh();
  }

  function select(selection, ctx, exclude = '', boundKey = '') {
    const { account, model, reasoningEffort, minimumReasoningEffort } = selection;
    const fail = (reason, axis, message) => { throw computeConflict(reason, axis, message); };
    const workspace = ctx.workspaceDir && workspaceKey(ctx.workspaceDir);
    const authorized = entries.filter(({ profile }) => profile.id !== exclude
      && (account === 'auto' || account === profile.id) && workspace && ctx.computeRepo !== undefined
      && profile.grants.some((g) => g.memberId === ctx.member?.memberId && g.workspace === workspace
        && g.repo === ctx.computeRepo && (!ctx.attachments?.length || g.allowAttachments)
        && (!(ctx.computeIsSuperMaster || ctx.isSuperMasterAsk) || g.allowSuperMaster)));
    if (!authorized.length) return fail('account_not_authorized', 'account', 'No selected Copilot account is authorized for this workspace and data.');
    const available = authorized.filter(({ cache, cooldownUntil, quotaRejected }) => (!boundKey || cache?.key === boundKey)
      && cache?.modelsUntil > now()
      && cooldownUntil <= now() && admitsQuota(cache.quotaUntil > now() ? cache.quota : null, quotaRejected));
    if (!available.length) return fail('catalog_or_quota_unavailable', 'account', 'No authorized Copilot account has a usable catalog and quota state.');
    let matchingModel = false;
    for (const { profile, cache, revision } of available) {
      const models = cache.models.filter((item) => item.selectable && item.multiplier !== null
        && item.multiplier <= profile.maxMultiplier && (model === 'auto' || item.id === model));
      matchingModel ||= models.length > 0;
      const candidates = models.flatMap((item) => {
        const ceiling = rank(profile.maxReasoningEffort) || EFFORTS.length;
        const floor = rank(minimumReasoningEffort);
        const efforts = (item.efforts ?? []).filter((effort) => rank(effort) >= floor && rank(effort) <= ceiling);
        const effort = reasoningEffort === 'auto'
          ? (efforts.includes(item.defaultEffort) ? item.defaultEffort : efforts[0]) : reasoningEffort;
        if (effort ? !efforts.includes(effort) : floor || profile.maxReasoningEffort) return [];
        return [{ model: item.id, reasoningEffort: effort || '', multiplier: item.multiplier }];
      }).sort((a, b) => a.multiplier - b.multiplier || a.model.localeCompare(b.model));
      if (candidates.length) return { ...candidates[0], profile: profile.id, key: cache.key, generation: cache.generation,
        token: cache.token, revision };
    }
    return matchingModel
      ? fail('reasoning_not_permitted', 'reasoningEffort', 'The selected Copilot model and account cannot satisfy the reasoning constraint.')
      : fail('model_not_permitted', 'model', 'The selected Copilot account cannot verify entitlement and approved cost for the model.');
  }

  return {
    start() {
      if (timer || stopped || !entries.length) return inFlight;
      const started = refresh();
      timer = setInterval(refresh, QUOTA_TTL);
      timer.unref?.();
      return started;
    },
    stop() { stopped = true; clearInterval(timer); return inFlight; },
    refresh,
    isCurrent(route, ctx) {
      try {
        const checked = select({ ...ctx.computeSelection, account: route.profile, model: route.model,
          reasoningEffort: route.reasoningEffort || 'auto' }, ctx, '', route.key);
        return checked.revision === route.revision && checked.reasoningEffort === route.reasoningEffort;
      } catch (error) {
        if (!error.computeConflict) throw error;
        return false;
      }
    },
    authChanged() {
      for (const entry of entries) invalidate(entry);
      refreshNow();
    },
    failure(route, { status, retryAfterSeconds }) {
      const entry = entries.find(({ profile, cache }) => profile.id === route.profile && cache?.key === route.key);
      if (!entry) return;
      invalidate(entry, status);
      if (status === 429) entry.cooldownUntil = now() + Math.max(1000, (retryAfterSeconds ?? 90) * 1000);
      if (status === 402) {
        entry.quotaRejected = true;
        entry.cooldownUntil = now() + QUOTA_TTL;
      }
      refreshNow();
    },
    select,
    snapshot() {
      return entries.map(({ profile, cache }) => ({
        account: profile.id,
        models: cache?.modelsUntil > now() ? structuredClone(cache.models) : null,
        quota: cache?.quotaUntil > now() ? structuredClone(cache.quota) : null,
      }));
    },
  };
}

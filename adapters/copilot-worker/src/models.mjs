// Migrated from Example-portal `copilot_relay_models.py`:
// Strict model ID validation (prevents CLI flag injection via `--model <value>`)
// and curated catalog verified against `copilot.exe 1.0.119-3`.

import { stat } from 'node:fs/promises';
import { selectRoleModel } from '../../shared/policy.mjs';

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const ROLE_MAX_AI_CREDITS = 1;
const RUNTIME_PROMPT_RESERVE = 8192;
const REASONING_FLOOR = { routine: 'medium', strong: 'xhigh' };
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const DEFAULT_COPILOT_MODELS = Object.freeze([
  'auto',
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-luna',
  'gpt-5.3-codex',
  'mai-code-2',
  'mai-code-2-flash',
  'mai-code-1.1-flash',
  'gemini-4-carbon',
  'gemini-4-neon',
  'grok-4.7',
  'grok-4.6',
]);

export function normalizeModelId(raw, { preserveProvider = false } = {}) {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (preserveProvider) {
    const parts = text.split('/');
    if (parts.length <= 2 && parts.every((id) => MODEL_ID_RE.test(id))) return text;
    throw new Error('Invalid model identifier in target catalog.');
  }
  const cleaned = text.includes('/') ? text.split('/').pop().trim() : text;
  if (!MODEL_ID_RE.test(cleaned)) {
    throw new Error(`Invalid Copilot model identifier: ${text.slice(0, 64)}`);
  }
  return cleaned;
}

export function modelPending(message) {
  return Object.assign(new Error(message), {
    code: 'ROLE_MODEL_UNAVAILABLE', failurePhase: 'model_pending', zeroSideEffect: true,
  });
}

export function qualifyModel(model, provider) {
  if (typeof model !== 'string' || typeof provider !== 'string'
    || !provider || provider.length > 64 || /[/\s\x00-\x1f\x7f]/u.test(provider)) return '';
  const bare = model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
  return MODEL_ID_RE.test(bare) && !['auto', 'fusion'].includes(bare) ? `${provider}/${bare}` : '';
}

export function roleReasoningEffort(intent, requested) {
  const floor = Object.hasOwn(REASONING_FLOOR, intent) ? REASONING_FLOOR[intent] : '';
  const effort = requested || floor;
  if (!floor || EFFORTS.indexOf(effort) < EFFORTS.indexOf(floor)) {
    throw modelPending('The requested reasoning effort is below the role hard floor.');
  }
  return effort;
}

function accountKey(value) {
  const host = typeof value?.host === 'string' ? value.host.toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '') : '';
  const login = typeof value?.login === 'string' ? value.login.toLowerCase() : '';
  return host && login ? `${host}/${login}` : '';
}

async function activeAccount(session, rpc, expectedIdentity) {
  const value = await rpc(() => session.rpc.accounts.get({ query: { kind: 'activeAccount' } }));
  const identity = accountKey(value?.account || value?.authInfo);
  if (value?.kind !== 'activeAccount' || !identity || identity !== expectedIdentity
    || value.account?.active === false
    || (accountKey(value.authInfo) && accountKey(value.authInfo) !== identity)) {
    throw modelPending('The live Copilot session account is missing or does not match the client account.');
  }
  return JSON.stringify([identity, value.account?.accountId || '', value.authSelectionId || '']);
}

export async function estimateRolePrompt({ prompt, systemPrompt, tools, attachments }) {
  // Count each UTF-8 byte as a token and reserve room for runtime-generated prompt material.
  // This local estimate and the SDK's post-call cap are not a hard assembled-token or billing guarantee.
  let tokens = RUNTIME_PROMPT_RESERVE + Buffer.byteLength(String(prompt || ''))
    + Buffer.byteLength(systemPrompt) + Buffer.byteLength(JSON.stringify(tools));
  for (const file of attachments) {
    const info = await stat(file.path).catch((error) => {
      throw modelPending(`Could not size a Copilot attachment (${error.code || 'read error'}).`);
    });
    if (!info.isFile()) throw modelPending('A Copilot attachment is not a regular file.');
    tokens += info.size + Buffer.byteLength(file.displayName) + 128;
  }
  return tokens;
}

export async function preflightRoleModel({
  client, session, rpc, intent, requestedModel, reasoningEffort, tools, vision,
  estimatedPromptTokens, checkExistingContext, previous,
}) {
  if (typeof client.getAuthStatus !== 'function' || typeof session.rpc?.accounts?.get !== 'function'
    || typeof session.rpc?.model?.list !== 'function' || typeof session.rpc?.model?.getCurrent !== 'function'
    || (!previous && typeof session.rpc?.model?.switchTo !== 'function')) {
    throw modelPending('This Copilot SDK runtime does not support session model preflight.');
  }
  const status = await rpc(() => client.getAuthStatus());
  const identity = accountKey(status);
  if (status?.isAuthenticated !== true || !identity) throw modelPending('Copilot client account could not be verified.');
  const account = await activeAccount(session, rpc, identity);
  if (previous && account !== previous.account) throw modelPending('The live Copilot account changed during the turn.');

  const { list } = await rpc(() => session.rpc.model.list({ skipCache: true }));
  if (!Array.isArray(list)) throw modelPending('Copilot did not return a fresh session model catalog.');
  let existingTokens = 0;
  if (checkExistingContext) {
    const snapshot = typeof session.rpc.metadata?.contextInfo === 'function'
      ? await rpc(() => session.rpc.metadata.contextInfo({
        promptTokenLimit: 0, outputTokenLimit: 0, resolveOutputTokenLimit: false,
      }))
      : null;
    const total = snapshot?.contextInfo?.totalTokens;
    if (!Number.isSafeInteger(total) || total < 0) {
      throw modelPending('The retained Copilot context could not be estimated; a bounded checkpoint is required.');
    }
    existingTokens = total;
  }
  const candidateRows = list.flatMap((entry) => {
    const id = qualifyModel(entry?.id, entry?.provider?.id);
    if (!id) return [];
    const limits = entry.capabilities?.limits;
    const context = limits?.max_context_window_tokens;
    const output = limits?.max_output_tokens;
    const prompt = limits?.max_prompt_tokens;
    const outputReserve = Number.isSafeInteger(output) && output > 0 ? output : RUNTIME_PROMPT_RESERVE;
    const capacity = Number.isSafeInteger(context) && context > outputReserve
      ? Math.min(Number.isSafeInteger(prompt) && prompt > 0 ? prompt : context, context - outputReserve) : 0;
    return [{
      ...entry, id, catalogId: entry.id,
      capabilities: { ...entry.capabilities, limits: { max_prompt_tokens: capacity } },
    }];
  });
  let exactRequest = previous?.selectedModel || requestedModel;
  if (exactRequest && !exactRequest.includes('/')) {
    const exactRows = candidateRows.filter(({ catalogId }) => catalogId === exactRequest);
    if (exactRows.length !== 1) throw modelPending('The requested Copilot model is absent or not unique across providers.');
    exactRequest = exactRows[0].id;
  }
  const estimated = estimatedPromptTokens + existingTokens;
  const selectedModel = selectRoleModel({
    intent, requestedModel: exactRequest,
    reasoningEffort, tools, vision, minPromptTokens: estimated, models: candidateRows,
  });
  if (!selectedModel) {
    throw modelPending('No exact enabled Copilot model meets the role reasoning, capability, reference multiplier and local context limits.');
  }
  const selected = candidateRows.find(({ id }) => id === selectedModel);
  if (!previous) {
    const switched = await rpc(() => session.rpc.model.switchTo({
      modelId: selected.catalogId, providerId: selected.provider.id, reasoningEffort, requireAvailable: true,
    }));
    if (!switched || switched.deferred || switched.queueId || switched.confirmation
      || switched.status === 'confirmation_required' || switched.persistenceError) {
      throw modelPending('Copilot did not immediately apply the qualified model selection.');
    }
  }
  const current = await rpc(() => session.rpc.model.getCurrent());
  if (qualifyModel(current?.modelId, current?.providerId) !== selectedModel || current.reasoningEffort !== reasoningEffort) {
    throw modelPending('Copilot did not confirm the exact provider, model and reasoning effort.');
  }
  if (await activeAccount(session, rpc, identity) !== account) throw modelPending('The live Copilot account changed during preflight.');
  return {
    account, selectedModel, catalogId: selected.catalogId,
    modelPreflight: {
      kind: 'soft', estimatedPromptTokens: estimated,
      promptTokenLimit: selected.capabilities.limits.max_prompt_tokens,
      referenceMultiplier: selected.billing.multiplier, maxAiCredits: ROLE_MAX_AI_CREDITS, reasoningEffort,
    },
  };
}

export function serializeModelList(models, { limit = 40 } = {}) {
  if (!Array.isArray(models) || models.length === 0) {
    return [...DEFAULT_COPILOT_MODELS];
  }
  const out = [];
  const seen = new Set();
  for (const item of models) {
    if (item && typeof item === 'object') {
      const policyState = item.policy && item.policy.state;
      if (String(policyState || '').toLowerCase() === 'disabled') continue;
    }
    const rawId = typeof item === 'string' ? item : (item && item.id);
    const id = String(rawId || '').trim();
    if (!id || seen.has(id) || !MODEL_ID_RE.test(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out.length > 0 ? out : [...DEFAULT_COPILOT_MODELS];
}

'use strict';

const { encryptFields, decryptFields, upsertCapabilityKey } = require('./capabilityVault');

const DEFAULT_AZURE_CLIENT_ID = '04b07795-8ddb-461a-bbee-02f9e1bf7b46';
const DEFAULT_AZURE_TENANT = 'organizations';
const AZURE_ARM_SCOPE = 'https://management.azure.com/user_impersonation';
const ARM_BASE = 'https://management.azure.com';
const MAX_FLOW_TTL_MS = 15 * 60 * 1000;
const SELECT_TTL_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15_000;

const TENANT_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const FLOW_TOKEN_PREFIX = 'azsp.';
const ARM_SPEECH_RESOURCE_ID_RE = /^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.CognitiveServices\/accounts\/[A-Za-z0-9._-]{1,64}$/i;

function getFlowSecret(env = process.env) {
  return String(env?.HUB_VAULT_KEY || env?.HUB_SESSION_SECRET || '').trim();
}

function sealFlowToken(payload, env = process.env) {
  const secret = getFlowSecret(env);
  if (!secret) return '';
  const envelope = encryptFields(payload, secret);
  return `${FLOW_TOKEN_PREFIX}${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')}`;
}

function unsealFlowToken(token, env = process.env) {
  if (typeof token !== 'string' || !token.startsWith(FLOW_TOKEN_PREFIX)) return null;
  const secret = getFlowSecret(env);
  if (!secret) return null;
  try {
    const raw = Buffer.from(token.slice(FLOW_TOKEN_PREFIX.length), 'base64url').toString('utf8');
    const envelope = JSON.parse(raw);
    const parsed = decryptFields(envelope, secret);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeTrustedVerificationUri(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return '';
    const trusted = (['microsoft.com', 'www.microsoft.com', 'aka.ms'].includes(u.hostname) && u.pathname === '/devicelogin')
      || (u.hostname === 'login.microsoft.com' && u.pathname === '/device')
      || (u.hostname === 'login.microsoftonline.com' && u.pathname === '/common/oauth2/deviceauth');
    return trusted ? u.href : '';
  } catch {
    return '';
  }
}

function resolveEntraConfig(env = process.env) {
  const rawTenant = String(env?.HUB_AZURE_TENANT_ID || DEFAULT_AZURE_TENANT).trim();
  const tenant = TENANT_RE.test(rawTenant) ? rawTenant : DEFAULT_AZURE_TENANT;
  const clientId = String(env?.HUB_AZURE_DEVICE_CLIENT_ID || DEFAULT_AZURE_CLIENT_ID).trim() || DEFAULT_AZURE_CLIENT_ID;
  return { tenant, clientId };
}

async function fetchJsonWithTimeout(url, init = {}, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Upstream request timed out')), HTTP_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
    const text = await res.text().catch(() => '');
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { rawText: text.slice(0, 300) }; }
    }
    return { ok: res.ok, status: res.status, networkError: false, data };
  } catch (err) {
    return { ok: false, status: 502, networkError: true, data: { error: String(err?.message || 'Upstream network error').slice(0, 200) } };
  } finally {
    clearTimeout(timer);
  }
}

function formatArmErrorDetail(data) {
  const raw = data?.error?.message || data?.error_description || data?.message || data?.rawText || (typeof data?.error === 'string' ? data.error : '');
  return String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);
}

async function startAzureSpeechDeviceCode({ memberId, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() }) {
  const cleanMemberId = String(memberId || '').trim();
  if (!cleanMemberId) return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  if (!getFlowSecret(env)) return { ok: false, status: 503, code: 'VAULT_SECRET_MISSING', error: 'Vault encryption secret is not configured.' };

  const { tenant, clientId } = resolveEntraConfig(env);
  const body = new URLSearchParams({ client_id: clientId, scope: AZURE_ARM_SCOPE });
  const res = await fetchJsonWithTimeout(
    `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body.toString() },
    fetchImpl,
  );
  if (!res.ok || !res.data?.device_code || !res.data?.user_code) {
    const detail = formatArmErrorDetail(res.data);
    return {
      ok: false,
      status: 502,
      code: 'AZURE_DEVICE_CODE_FAILED',
      error: `无法向 Microsoft Entra ID 发起设备码登录（HTTP ${res.status}）${detail ? `：${detail}` : ''}`.slice(0, 280),
    };
  }
  const verificationUri = normalizeTrustedVerificationUri(
    String(res.data.verification_uri || res.data.verification_url || 'https://login.microsoft.com/device').trim(),
  );
  if (!verificationUri) {
    return { ok: false, status: 502, code: 'UNTRUSTED_VERIFICATION_URI', error: 'Entra ID 返回了不受信任的登录链接。' };
  }
  const expiresIn = Math.max(60, Math.min(Math.floor(MAX_FLOW_TTL_MS / 1000), Number(res.data.expires_in) || 900));
  const interval = Math.max(3, Math.min(30, Number(res.data.interval) || 5));
  const flowId = sealFlowToken({
    v: 1,
    kind: 'device_code',
    ownerMemberId: cleanMemberId,
    tenant,
    clientId,
    deviceCode: String(res.data.device_code),
    expiresAt: now + expiresIn * 1000,
    interval,
  }, env);
  return {
    ok: true,
    flowId,
    userCode: String(res.data.user_code).trim(),
    verificationUri,
    expiresIn,
    interval,
  };
}

async function discoverSpeechResources(accessToken, fetchImpl = globalThis.fetch) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  const subsRes = await fetchJsonWithTimeout(`${ARM_BASE}/subscriptions?api-version=2022-12-01`, { method: 'GET', headers }, fetchImpl);
  if (!subsRes.ok) {
    const detail = formatArmErrorDetail(subsRes.data);
    return { ok: false, error: `无法列出 Azure 订阅（HTTP ${subsRes.status}）${detail ? `：${detail}` : ''}` };
  }
  const subs = (Array.isArray(subsRes.data?.value) ? subsRes.data.value : [])
    .filter((s) => s && typeof s.subscriptionId === 'string' && (!s.state || s.state === 'Enabled'))
    .slice(0, 20);

  const resources = [];
  for (const sub of subs) {
    const subId = encodeURIComponent(sub.subscriptionId);
    const accRes = await fetchJsonWithTimeout(
      `${ARM_BASE}/subscriptions/${subId}/providers/Microsoft.CognitiveServices/accounts?api-version=2023-05-01`,
      { method: 'GET', headers },
      fetchImpl,
    );
    if (!accRes.ok) continue;
    const items = Array.isArray(accRes.data?.value) ? accRes.data.value : [];
    for (const acc of items) {
      const kind = String(acc?.kind || '').trim();
      const id = String(acc?.id || '').trim();
      if ((kind !== 'SpeechServices' && kind !== 'CognitiveServices') || !ARM_SPEECH_RESOURCE_ID_RE.test(id)) continue;
      const rgMatch = id.match(/\/resourceGroups\/([^/]+)\//i);
      resources.push({
        id,
        name: String(acc.name || '').trim().slice(0, 80),
        kind,
        location: String(acc.location || '').trim().toLowerCase().slice(0, 40),
        resourceGroup: rgMatch ? rgMatch[1] : '',
        subscriptionName: String(sub.displayName || sub.subscriptionId).trim().slice(0, 80),
      });
    }
  }
  return { ok: true, resources };
}

async function fetchAndSaveSpeechKey(store, { accessToken, resource, memberId, env, fetchImpl, now }) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  const keysRes = await fetchJsonWithTimeout(
    `${ARM_BASE}${resource.id}/listKeys?api-version=2023-05-01`,
    { method: 'POST', headers },
    fetchImpl,
  );
  const key = String(keysRes.data?.key1 || keysRes.data?.key2 || '').trim();
  if (!keysRes.ok || !key) {
    const detail = formatArmErrorDetail(keysRes.data);
    return {
      ok: false,
      status: 502,
      code: 'AZURE_LIST_KEYS_FAILED',
      error: `读取资源「${resource.name}」密钥失败（HTTP ${keysRes.status}）${detail ? `：${detail}` : ''}，请确认账号具备 Cognitive Services Contributor 权限。`,
    };
  }
  const saved = await upsertCapabilityKey(store, {
    keyId: 'azure_speech',
    fields: { key, region: resource.location },
    updatedBy: memberId,
    env,
    fetchImpl,
    ...(now !== undefined ? { now } : {}),
  });
  if (!saved.ok) return saved;
  return {
    ok: true,
    status: 'imported',
    keyId: 'azure_speech',
    verified: saved.key?.verified || null,
    resource: {
      name: resource.name,
      location: resource.location,
      resourceGroup: resource.resourceGroup,
      subscriptionName: resource.subscriptionName,
    },
  };
}

async function pollAzureSpeechDeviceCode(store, { flowId, memberId, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() }) {
  const flow = unsealFlowToken(flowId, env);
  if (!flow || flow.ownerMemberId !== memberId) {
    return { ok: false, status: 400, code: 'INVALID_FLOW_ID', error: '无效的登录会话 ID。' };
  }
  if (!Number.isFinite(flow.expiresAt) || flow.expiresAt <= now) {
    return { ok: false, status: 410, code: 'FLOW_EXPIRED', error: '设备码已过期，请重新发起登录。' };
  }
  if (flow.kind === 'select_resource' && flow.accessToken && Array.isArray(flow.resources)) {
    return { ok: true, status: 'select_resource', flowId, resources: flow.resources };
  }
  if (flow.kind !== 'device_code' || !flow.deviceCode) {
    return { ok: false, status: 400, code: 'INVALID_FLOW_ID', error: '无效的登录会话状态。' };
  }

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: flow.clientId,
    device_code: flow.deviceCode,
  });
  const tokenRes = await fetchJsonWithTimeout(
    `https://login.microsoftonline.com/${encodeURIComponent(flow.tenant)}/oauth2/v2.0/token`,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body.toString() },
    fetchImpl,
  );
  if (tokenRes.networkError) {
    return { ok: true, status: 'pending', interval: Math.min(30, (Number(flow.interval) || 5) + 2) };
  }
  if (!tokenRes.ok || !tokenRes.data?.access_token) {
    const errCode = String(tokenRes.data?.error || '').trim();
    if (errCode === 'authorization_pending') return { ok: true, status: 'pending', interval: flow.interval };
    if (errCode === 'slow_down') {
      const nextInterval = Math.min(30, (Number(flow.interval) || 5) + 5);
      const nextFlowId = sealFlowToken({ ...flow, interval: nextInterval }, env);
      return { ok: true, status: 'pending', interval: nextInterval, flowId: nextFlowId };
    }
    if (errCode === 'expired_token') return { ok: false, status: 410, code: 'FLOW_EXPIRED', error: '设备码已过期，请重新发起登录。' };
    if (errCode === 'authorization_declined') return { ok: false, status: 400, code: 'AUTH_DECLINED', error: '已取消 Azure 登录授权。' };
    const detail = formatArmErrorDetail(tokenRes.data);
    return { ok: false, status: 502, code: 'AZURE_TOKEN_FAILED', error: `Azure 登录失败（HTTP ${tokenRes.status}）${detail ? `：${detail}` : ''}`.slice(0, 280) };
  }

  const accessToken = String(tokenRes.data.access_token);
  const discovered = await discoverSpeechResources(accessToken, fetchImpl);
  if (!discovered.ok) {
    return { ok: false, status: 502, code: 'AZURE_ARM_FAILED', error: discovered.error };
  }
  if (discovered.resources.length === 0) {
    return { ok: true, status: 'no_resources', error: '当前 Azure 账号下未找到 SpeechServices 资源，请在 Azure Portal 创建或手动填写 Key。' };
  }
  if (discovered.resources.length === 1) {
    return fetchAndSaveSpeechKey(store, { accessToken, resource: discovered.resources[0], memberId, env, fetchImpl, now });
  }

  const selectFlowId = sealFlowToken({
    v: 1,
    kind: 'select_resource',
    ownerMemberId: memberId,
    accessToken,
    resources: discovered.resources,
    expiresAt: Math.min(flow.expiresAt, now + SELECT_TTL_MS),
  }, env);
  return { ok: true, status: 'select_resource', flowId: selectFlowId, resources: discovered.resources };
}

async function importSelectedAzureSpeechResource(store, { flowId, resourceId, memberId, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() }) {
  const cleanResId = String(resourceId || '').trim();
  const flow = unsealFlowToken(flowId, env);
  if (!flow || flow.ownerMemberId !== memberId || flow.kind !== 'select_resource' || !flow.accessToken || !Array.isArray(flow.resources)) {
    return { ok: false, status: 400, code: 'INVALID_FLOW_ID', error: '登录会话无效，请重新登录。' };
  }
  if (!Number.isFinite(flow.expiresAt) || flow.expiresAt <= now) {
    return { ok: false, status: 410, code: 'FLOW_EXPIRED', error: '登录会话已过期，请重新登录。' };
  }
  const matched = flow.resources.find((r) => r.id === cleanResId);
  if (!matched) {
    return { ok: false, status: 400, code: 'INVALID_RESOURCE', error: '所选 Azure Speech 资源不在授权列表内。' };
  }
  return fetchAndSaveSpeechKey(store, { accessToken: flow.accessToken, resource: matched, memberId, env, fetchImpl, now });
}

function resetAzureSpeechFlowsForTest() {}

module.exports = {
  startAzureSpeechDeviceCode,
  pollAzureSpeechDeviceCode,
  importSelectedAzureSpeechResource,
  resetAzureSpeechFlowsForTest,
};

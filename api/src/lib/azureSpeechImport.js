'use strict';

const crypto = require('node:crypto');
const { upsertCapabilityKey } = require('./capabilityVault');

const DEFAULT_AZURE_CLIENT_ID = '04b07795-8ddb-461a-bbee-02f9e1bf7b46';
const DEFAULT_AZURE_TENANT = 'organizations';
const AZURE_ARM_SCOPE = 'https://management.azure.com/user_impersonation';
const ARM_BASE = 'https://management.azure.com';
const MAX_ACTIVE_FLOWS = 16;
const MAX_FLOW_TTL_MS = 15 * 60 * 1000;
const SELECT_TTL_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15_000;

const TENANT_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const FLOW_ID_RE = /^azsp_[a-f0-9]{16,32}$/;
const ARM_SPEECH_RESOURCE_ID_RE = /^\/subscriptions\/[a-f0-9-]{36}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.CognitiveServices\/accounts\/[A-Za-z0-9._-]{1,64}$/i;

const activeFlows = new Map();

function pruneExpiredFlows(now = Date.now()) {
  for (const [id, flow] of activeFlows.entries()) {
    if (!flow || flow.expiresAt <= now) activeFlows.delete(id);
  }
  while (activeFlows.size >= MAX_ACTIVE_FLOWS) {
    const oldestKey = activeFlows.keys().next().value;
    if (!oldestKey) break;
    activeFlows.delete(oldestKey);
  }
}

function isTrustedVerificationUri(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'microsoft.com' || host === 'www.microsoft.com' || host === 'login.microsoftonline.com';
  } catch {
    return false;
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
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text().catch(() => '');
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { rawText: text.slice(0, 300) }; }
    }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

async function startAzureSpeechDeviceCode({ memberId, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() }) {
  const cleanMemberId = String(memberId || '').trim();
  if (!cleanMemberId) return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unauthorized' };
  pruneExpiredFlows(now);

  const { tenant, clientId } = resolveEntraConfig(env);
  const body = new URLSearchParams({ client_id: clientId, scope: AZURE_ARM_SCOPE });
  const res = await fetchJsonWithTimeout(
    `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body.toString() },
    fetchImpl,
  );
  if (!res.ok || !res.data?.device_code || !res.data?.user_code) {
    return {
      ok: false,
      status: 502,
      code: 'AZURE_DEVICE_CODE_FAILED',
      error: String(res.data?.error_description || res.data?.error || '无法向 Microsoft Entra ID 发起设备码登录，请稍后重试。').slice(0, 240),
    };
  }
  const verificationUri = String(res.data.verification_uri || res.data.verification_url || 'https://microsoft.com/devicelogin').trim();
  if (!isTrustedVerificationUri(verificationUri)) {
    return { ok: false, status: 502, code: 'UNTRUSTED_VERIFICATION_URI', error: 'Entra ID 返回了不受信任的登录链接。' };
  }
  const expiresIn = Math.max(60, Math.min(Math.floor(MAX_FLOW_TTL_MS / 1000), Number(res.data.expires_in) || 900));
  const interval = Math.max(3, Math.min(30, Number(res.data.interval) || 5));
  const flowId = `azsp_${crypto.randomBytes(12).toString('hex')}`;
  activeFlows.set(flowId, {
    flowId,
    ownerMemberId: cleanMemberId,
    tenant,
    clientId,
    deviceCode: String(res.data.device_code),
    expiresAt: now + expiresIn * 1000,
    interval,
    accessToken: '',
    resources: null,
  });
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
    return { ok: false, error: `无法列出 Azure 订阅（HTTP ${subsRes.status}）` };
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
    return {
      ok: false,
      status: 502,
      code: 'AZURE_LIST_KEYS_FAILED',
      error: `读取资源「${resource.name}」密钥失败（HTTP ${keysRes.status}），请确认账号具备 Cognitive Services Contributor 权限。`,
    };
  }
  const saved = await upsertCapabilityKey(store, {
    keyId: 'azure_speech',
    fields: { key, region: resource.location },
    updatedBy: memberId,
    env,
    ...(now !== undefined ? { now } : {}),
  });
  if (!saved.ok) return saved;
  return {
    ok: true,
    status: 'imported',
    keyId: 'azure_speech',
    resource: {
      name: resource.name,
      location: resource.location,
      resourceGroup: resource.resourceGroup,
      subscriptionName: resource.subscriptionName,
    },
  };
}

async function pollAzureSpeechDeviceCode(store, { flowId, memberId, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() }) {
  pruneExpiredFlows(now);
  const cleanFlowId = String(flowId || '').trim();
  if (!FLOW_ID_RE.test(cleanFlowId)) return { ok: false, status: 400, code: 'INVALID_FLOW_ID', error: '无效的登录会话 ID。' };
  const flow = activeFlows.get(cleanFlowId);
  if (!flow || flow.ownerMemberId !== memberId) {
    return { ok: false, status: 404, code: 'FLOW_EXPIRED', error: '设备码已过期或不存在，请重新发起登录。' };
  }
  if (flow.accessToken && Array.isArray(flow.resources)) {
    return { ok: true, status: 'select_resource', flowId: cleanFlowId, resources: flow.resources };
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
  if (!tokenRes.ok || !tokenRes.data?.access_token) {
    const errCode = String(tokenRes.data?.error || '').trim();
    if (errCode === 'authorization_pending') return { ok: true, status: 'pending', interval: flow.interval };
    if (errCode === 'slow_down') {
      flow.interval = Math.min(30, flow.interval + 5);
      return { ok: true, status: 'pending', interval: flow.interval };
    }
    activeFlows.delete(cleanFlowId);
    if (errCode === 'expired_token') return { ok: false, status: 410, code: 'FLOW_EXPIRED', error: '设备码已过期，请重新发起登录。' };
    if (errCode === 'authorization_declined') return { ok: false, status: 400, code: 'AUTH_DECLINED', error: '已取消 Azure 登录授权。' };
    return { ok: false, status: 502, code: 'AZURE_TOKEN_FAILED', error: String(tokenRes.data?.error_description || errCode || 'Azure 登录失败').slice(0, 240) };
  }

  const accessToken = String(tokenRes.data.access_token);
  const discovered = await discoverSpeechResources(accessToken, fetchImpl);
  if (!discovered.ok) {
    activeFlows.delete(cleanFlowId);
    return { ok: false, status: 502, code: 'AZURE_ARM_FAILED', error: discovered.error };
  }
  if (discovered.resources.length === 0) {
    activeFlows.delete(cleanFlowId);
    return { ok: true, status: 'no_resources', error: '当前 Azure 账号下未找到 SpeechServices 资源，请在 Azure Portal 创建或手动填写 Key。' };
  }
  if (discovered.resources.length === 1) {
    activeFlows.delete(cleanFlowId);
    return fetchAndSaveSpeechKey(store, { accessToken, resource: discovered.resources[0], memberId, env, fetchImpl, now });
  }

  // Multiple Speech resources: hold token briefly in memory until user selects one
  flow.accessToken = accessToken;
  flow.resources = discovered.resources;
  flow.expiresAt = Math.min(flow.expiresAt, now + SELECT_TTL_MS);
  return { ok: true, status: 'select_resource', flowId: cleanFlowId, resources: discovered.resources };
}

async function importSelectedAzureSpeechResource(store, { flowId, resourceId, memberId, env = process.env, fetchImpl = globalThis.fetch, now = Date.now() }) {
  pruneExpiredFlows(now);
  const cleanFlowId = String(flowId || '').trim();
  const cleanResId = String(resourceId || '').trim();
  if (!FLOW_ID_RE.test(cleanFlowId)) return { ok: false, status: 400, code: 'INVALID_FLOW_ID', error: '无效的登录会话 ID。' };
  const flow = activeFlows.get(cleanFlowId);
  if (!flow || flow.ownerMemberId !== memberId || !flow.accessToken || !Array.isArray(flow.resources)) {
    return { ok: false, status: 404, code: 'FLOW_EXPIRED', error: '登录会话已过期，请重新登录。' };
  }
  const matched = flow.resources.find((r) => r.id === cleanResId);
  if (!matched) {
    return { ok: false, status: 400, code: 'INVALID_RESOURCE', error: '所选 Azure Speech 资源不在授权列表内。' };
  }
  const token = flow.accessToken;
  flow.accessToken = '';
  activeFlows.delete(cleanFlowId);
  return fetchAndSaveSpeechKey(store, { accessToken: token, resource: matched, memberId, env, fetchImpl, now });
}

function resetAzureSpeechFlowsForTest() {
  activeFlows.clear();
}

module.exports = {
  startAzureSpeechDeviceCode,
  pollAzureSpeechDeviceCode,
  importSelectedAzureSpeechResource,
  resetAzureSpeechFlowsForTest,
};

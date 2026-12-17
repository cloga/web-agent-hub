'use strict';

const crypto = require('node:crypto');
const { app } = require('@azure/functions');
const {
  authenticateLogin,
  authenticateMemberRequest,
  authenticateMemberWithMethod,
  buildClearSessionCookie,
  buildSessionCookie,
  getAuthConfig,
  isSecureRequest,
  loadMembers,
  sha256Hex,
  signSessionToken,
  toPublicMember,
} = require('../lib/auth');
const { ROLES, resolveDefaultExecutionMode, sanitizeId } = require('../lib/protocol');
const { getStore } = require('../lib/store');
const { loadBootstrapBranding } = require('../lib/branding');
const { getPresetToolkits } = require('../lib/groupChat');
const {
  deriveWebAuthnContext,
  toBase64Url,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} = require('../lib/webauthn');

const INVITE_TTL_SEC = 600; // 10 minutes
const CHALLENGE_TTL_SEC = 300; // 5 minutes
const QR_LOGIN_TTL_SEC = 120; // 2 minutes

function summarizeUserAgent(request) {
  const ua = request && request.headers
    ? (typeof request.headers.get === 'function' ? request.headers.get('user-agent') : request.headers['user-agent']) || ''
    : '';
  const s = String(ua);
  let os = '未知设备';
  if (/Windows NT 10\.0/i.test(s)) os = 'Windows 10/11';
  else if (/Windows NT 6\.1/i.test(s)) os = 'Windows 7';
  else if (/Windows/i.test(s)) os = 'Windows 电脑';
  else if (/Macintosh|Mac OS X/i.test(s)) os = 'Mac 电脑';
  else if (/iPad/i.test(s)) os = 'iPad';
  else if (/iPhone/i.test(s)) os = 'iPhone';
  else if (/Android/i.test(s)) os = 'Android 设备';
  else if (/Linux/i.test(s)) os = 'Linux 电脑';

  let browser = '';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/Chrome\//i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s)) browser = 'Safari';

  return browser ? `${os} · ${browser}` : os;
}

function toPublicPasskey(pk) {
  return {
    credentialId: pk.credentialId,
    memberId: pk.memberId,
    deviceLabel: pk.deviceLabel,
    createdAt: pk.createdAt,
    lastUsedAt: pk.lastUsedAt,
  };
}

async function handleLogin(request) {
  const authConfig = getAuthConfig();
  if (!authConfig.passcodeEnabled) {
    return { status: 403, jsonBody: { error: '口令登录已关闭，请使用 Passkey 或 GitHub 登录。' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  const passcode = String(body.passcode || '').trim();
  const memberIdHint = String(body.memberId || '').trim();
  if (!passcode) {
    return { status: 400, jsonBody: { error: 'Passcode is required.' } };
  }
  const member = authenticateLogin(passcode, memberIdHint);
  if (!member) {
    return { status: 401, jsonBody: { error: '口令不正确，请重试。' } };
  }
  const token = signSessionToken(member.memberId);
  const cookie = buildSessionCookie(token, { secure: isSecureRequest(request) });
  return {
    status: 200,
    headers: {
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
    },
    jsonBody: {
      authenticated: true,
      authMethod: 'cookie',
      member: toPublicMember(member),
    },
  };
}

async function handleLogout(request) {
  const cookie = buildClearSessionCookie({ secure: isSecureRequest(request) });
  return {
    status: 200,
    headers: {
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
    },
    jsonBody: { authenticated: false },
  };
}

async function handleMe(request, context) {
  const authConfig = getAuthConfig();
  const systemDefaults = { executionMode: resolveDefaultExecutionMode() };
  const { member, authMethod } = authenticateMemberWithMethod(request);
  const branding = await loadBootstrapBranding(getStore, Boolean(member), context);
  if (!member) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { authenticated: false, member: null, authMethod: null, authConfig, systemDefaults, branding },
    };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      authenticated: true,
      authMethod,
      member: toPublicMember(member),
      authConfig,
      systemDefaults,
      branding,
    },
  };
}

async function handleAdminOverview(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  const store = getStore();
  const members = loadMembers().map(toPublicMember);
  const passkeys = (await store.listPasskeys()).map(toPublicPasskey);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { members, passkeys },
  };
}

async function handleToolkitCatalog(request, context) {
  if (!authenticateMemberRequest(request)) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  const headers = { 'Cache-Control': 'no-store' };
  try {
    return { status: 200, headers, jsonBody: { toolkits: getPresetToolkits() } };
  } catch (error) {
    context.error(error.message);
    return { status: 503, headers, jsonBody: { error: '预设工具箱配置无效，请联系管理员。' } };
  }
}

app.http('toolkitCatalog', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'toolkit-catalog',
  handler: handleToolkitCatalog,
});

async function handleCreateInvite(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };
  if (member.role !== ROLES.OWNER) return { status: 403, jsonBody: { error: 'Forbidden' } };

  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const targetMemberId = sanitizeId(body.memberId);
  const targetMember = loadMembers().find((m) => m.memberId === targetMemberId);
  if (!targetMember) {
    return { status: 404, jsonBody: { error: '未找到指定家庭成员。' } };
  }

  const deviceLabel = String(body.deviceLabel || `${targetMember.displayName}的手机`).slice(0, 60);
  const inviteToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(inviteToken);

  const store = getStore();
  const invite = await store.createInvite({
    tokenHash,
    memberId: targetMember.memberId,
    deviceLabel,
    createdBy: member.memberId,
    ttlSec: INVITE_TTL_SEC,
  });

  const { origin } = deriveWebAuthnContext(request);
  const inviteUrl = `${origin}/?invite=${encodeURIComponent(inviteToken)}`;

  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      inviteId: invite.inviteId,
      memberId: targetMember.memberId,
      displayName: targetMember.displayName,
      role: targetMember.role,
      deviceLabel: invite.deviceLabel,
      expiresAt: invite.expiresAt,
      ttlSec: INVITE_TTL_SEC,
      inviteUrl,
    },
  };
}

async function handleInspectInvite(request) {
  const token = String((request.params && request.params.token) || '').trim();
  if (!token || token.length < 16) {
    return { status: 404, jsonBody: { valid: false, error: '邀请链接无效。' } };
  }

  const store = getStore();
  const invite = await store.getInvite(sha256Hex(token));
  if (!invite || invite.consumed || Date.now() > Date.parse(invite.expiresAt)) {
    return {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { valid: false, error: '邀请二维码已过期或已被使用，请让管理员重新生成。' },
    };
  }

  const targetMember = loadMembers().find((m) => m.memberId === invite.memberId);
  if (!targetMember) {
    return { status: 404, jsonBody: { valid: false, error: '成员配置已不存在。' } };
  }

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      valid: true,
      memberId: targetMember.memberId,
      displayName: targetMember.displayName,
      role: targetMember.role,
      deviceLabel: invite.deviceLabel,
      expiresAt: invite.expiresAt,
    },
  };
}

async function handlePasskeyRegisterOptions(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const store = getStore();
  let targetMember = null;
  let inviteTokenHash = '';
  let defaultLabel = '';

  const inviteToken = String(body.inviteToken || '').trim();
  if (inviteToken) {
    inviteTokenHash = sha256Hex(inviteToken);
    const invite = await store.getInvite(inviteTokenHash);
    if (!invite || invite.consumed || Date.now() > Date.parse(invite.expiresAt)) {
      return { status: 404, jsonBody: { error: '邀请二维码已过期或已被使用，请让管理员重新生成。' } };
    }
    targetMember = loadMembers().find((m) => m.memberId === invite.memberId) || null;
    defaultLabel = invite.deviceLabel || '';
  } else {
    targetMember = authenticateMemberRequest(request);
  }

  if (!targetMember) {
    return { status: 401, jsonBody: { error: '需要有效的邀请二维码或已登录会话。' } };
  }

  const deviceLabel = String(body.deviceLabel || defaultLabel || `${targetMember.displayName}的设备`).slice(0, 60);
  const challenge = crypto.randomBytes(32).toString('base64url');
  await store.createChallenge({
    challenge,
    type: 'register',
    memberId: targetMember.memberId,
    inviteTokenHash,
    deviceLabel,
    ttlSec: CHALLENGE_TTL_SEC,
  });

  const existingPasskeys = await store.listPasskeys(targetMember.memberId);
  const { rpId, rpName } = deriveWebAuthnContext(request);

  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      challenge,
      rp: { name: rpName, id: rpId },
      user: {
        id: toBase64Url(Buffer.from(targetMember.memberId, 'utf8')),
        name: targetMember.memberId,
        displayName: targetMember.displayName,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      timeout: 120000,
      attestation: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'preferred',
      },
      excludeCredentials: existingPasskeys.map((pk) => ({
        type: 'public-key',
        id: pk.credentialId,
      })),
    },
  };
}

async function handlePasskeyRegisterVerify(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const challenge = String(body.challenge || '').trim();
  const credential = body.credential;
  if (!challenge || !credential || !credential.response) {
    return { status: 400, jsonBody: { error: 'Missing Passkey registration payload.' } };
  }

  const store = getStore();
  const challengeRec = await store.consumeChallenge(challenge);
  if (!challengeRec || challengeRec.type !== 'register') {
    return { status: 400, jsonBody: { error: '注册验证已过期，请重试。' } };
  }

  const targetMember = loadMembers().find((m) => m.memberId === challengeRec.memberId);
  if (!targetMember) {
    return { status: 404, jsonBody: { error: '成员配置不存在。' } };
  }

  const { rpId, origin } = deriveWebAuthnContext(request);
  let verified;
  try {
    verified = verifyRegistrationResponse({
      response: credential.response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });
  } catch (err) {
    return { status: 400, jsonBody: { error: `Passkey 校验失败：${err.message}` } };
  }

  if (challengeRec.inviteTokenHash) {
    const consumed = await store.consumeInvite(challengeRec.inviteTokenHash);
    if (!consumed) {
      return { status: 409, jsonBody: { error: '该邀请二维码已被使用或已过期。' } };
    }
  }

  const deviceLabel = String(body.deviceLabel || challengeRec.deviceLabel || `${targetMember.displayName}的设备`).slice(0, 60);
  const saved = await store.savePasskey({
    credentialId: verified.credentialId,
    memberId: targetMember.memberId,
    publicKeyJwk: verified.publicKeyJwk,
    alg: verified.alg,
    signCount: verified.signCount,
    deviceLabel,
    transports: Array.isArray(credential.response.transports) ? credential.response.transports : [],
  });

  const token = signSessionToken(targetMember.memberId);
  const cookie = buildSessionCookie(token, { secure: isSecureRequest(request) });

  return {
    status: 200,
    headers: {
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
    },
    jsonBody: {
      authenticated: true,
      authMethod: 'cookie',
      member: toPublicMember(targetMember),
      passkey: toPublicPasskey(saved),
    },
  };
}

async function handlePasskeyLoginOptions(request) {
  const store = getStore();
  const challenge = crypto.randomBytes(32).toString('base64url');
  await store.createChallenge({
    challenge,
    type: 'login',
    ttlSec: CHALLENGE_TTL_SEC,
  });
  const { rpId } = deriveWebAuthnContext(request);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      challenge,
      rpId,
      timeout: 120000,
      userVerification: 'preferred',
    },
  };
}

async function handlePasskeyLoginVerify(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }

  const challenge = String(body.challenge || '').trim();
  const credential = body.credential;
  const credentialId = String((credential && (credential.id || credential.rawId)) || '').trim();
  if (!challenge || !credentialId || !credential || !credential.response) {
    return { status: 400, jsonBody: { error: 'Missing Passkey login payload.' } };
  }

  const store = getStore();
  const challengeRec = await store.consumeChallenge(challenge);
  if (!challengeRec || challengeRec.type !== 'login') {
    return { status: 400, jsonBody: { error: '登录验证已过期，请重试。' } };
  }

  const stored = await store.getPasskey(credentialId);
  if (!stored) {
    return { status: 401, jsonBody: { error: '未识别的 Passkey，或该设备已被管理员吊销。' } };
  }

  const { rpId, origin } = deriveWebAuthnContext(request);
  let verified;
  try {
    verified = verifyAuthenticationResponse({
      response: credential.response,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      credential: stored,
    });
  } catch (err) {
    return { status: 401, jsonBody: { error: `Passkey 验证失败：${err.message}` } };
  }

  const member = loadMembers().find((m) => m.memberId === stored.memberId);
  if (!member) {
    return { status: 403, jsonBody: { error: '该成员账号已停用。' } };
  }

  await store.updatePasskeyUsage(stored.credentialId, verified.newSignCount);

  const token = signSessionToken(member.memberId);
  const cookie = buildSessionCookie(token, { secure: isSecureRequest(request) });

  return {
    status: 200,
    headers: {
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
    },
    jsonBody: {
      authenticated: true,
      authMethod: 'cookie',
      member: toPublicMember(member),
    },
  };
}

async function handleDeletePasskey(request) {
  const member = authenticateMemberRequest(request);
  if (!member) return { status: 401, jsonBody: { error: 'Unauthorized' } };

  const credentialId = String((request.params && request.params.credentialId) || '').trim();
  if (!credentialId) return { status: 400, jsonBody: { error: 'credentialId is required.' } };

  const store = getStore();
  const existing = await store.getPasskey(credentialId);
  if (!existing) return { status: 404, jsonBody: { error: '未找到该设备 Passkey。' } };
  if (member.role !== ROLES.OWNER && existing.memberId !== member.memberId) {
    return { status: 403, jsonBody: { error: 'Forbidden' } };
  }

  await store.deletePasskey(credentialId);
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: { deleted: true, credentialId },
  };
}

async function handleQrLoginStart(request) {
  const store = getStore();
  const token = crypto.randomBytes(24).toString('base64url');
  const pollSecret = crypto.randomBytes(24).toString('base64url');
  const deviceHint = summarizeUserAgent(request);
  const record = await store.createQrLogin({
    tokenHash: sha256Hex(token),
    pollSecretHash: sha256Hex(pollSecret),
    deviceHint,
    ttlSec: QR_LOGIN_TTL_SEC,
  });
  const { origin } = deriveWebAuthnContext(request);
  return {
    status: 201,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      token,
      pollSecret,
      loginUrl: `${origin}/?qrlogin=${encodeURIComponent(token)}`,
      deviceHint: record.deviceHint,
      expiresAt: record.expiresAt,
    },
  };
}

async function handleQrLoginInspect(request) {
  const token = String((request.params && request.params.token) || '').trim();
  if (!token) {
    return { status: 400, jsonBody: { error: 'Missing QR login token.' } };
  }
  const store = getStore();
  const rec = await store.getQrLogin(sha256Hex(token));
  if (!rec || rec.consumed || Date.now() > Date.parse(rec.expiresAt)) {
    return { status: 404, jsonBody: { error: '二维码已过期或已被使用，请在电脑上刷新二维码。' } };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      status: rec.status,
      deviceHint: rec.deviceHint,
      expiresAt: rec.expiresAt,
    },
  };
}

async function handleQrLoginApprove(request) {
  const member = authenticateMemberRequest(request);
  if (!member) {
    return { status: 401, jsonBody: { error: '请先在手机上登录，再确认授权电脑登录。' } };
  }
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  const token = String(body.token || '').trim();
  if (!token) {
    return { status: 400, jsonBody: { error: 'Missing token.' } };
  }
  const approve = body.approve !== false;
  const store = getStore();
  const decided = await store.decideQrLogin(sha256Hex(token), {
    approve,
    memberId: member.memberId,
  });
  if (!decided) {
    return { status: 409, jsonBody: { error: '二维码已过期或已处理，请在电脑上重新生成。' } };
  }
  return {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
    jsonBody: {
      ok: true,
      status: decided.status,
      deviceHint: decided.deviceHint,
    },
  };
}

async function handleQrLoginPoll(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return { status: 400, jsonBody: { error: 'Invalid JSON body.' } };
  }
  const token = String(body.token || '').trim();
  const pollSecret = String(body.pollSecret || '').trim();
  if (!token || !pollSecret) {
    return { status: 400, jsonBody: { error: 'Missing token or pollSecret.' } };
  }
  const tokenHash = sha256Hex(token);
  const pollSecretHash = sha256Hex(pollSecret);
  const store = getStore();
  const rec = await store.getQrLogin(tokenHash);
  if (!rec || rec.consumed || Date.now() > Date.parse(rec.expiresAt)) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { status: 'expired' },
    };
  }
  const a = Buffer.from(String(rec.pollSecretHash || ''), 'utf8');
  const b = Buffer.from(pollSecretHash, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { status: 403, jsonBody: { error: 'Invalid poll secret.' } };
  }

  if (rec.status === 'pending') {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { status: 'pending' },
    };
  }
  if (rec.status === 'rejected') {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { status: 'rejected' },
    };
  }

  const consumed = await store.consumeQrLogin(tokenHash, pollSecretHash);
  if (!consumed || !consumed.approvedMemberId) {
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      jsonBody: { status: 'expired' },
    };
  }

  const member = loadMembers().find((m) => m.memberId === consumed.approvedMemberId);
  if (!member) {
    return { status: 403, jsonBody: { error: '该成员账号已停用。' } };
  }

  const sessionToken = signSessionToken(member.memberId);
  const cookie = buildSessionCookie(sessionToken, isSecureRequest(request));
  return {
    status: 200,
    headers: {
      'Set-Cookie': cookie,
      'Cache-Control': 'no-store',
    },
    jsonBody: {
      status: 'approved',
      authenticated: true,
      authMethod: 'cookie',
      member: toPublicMember(member),
    },
  };
}

app.http('authQrLoginStart', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/qr-login/start',
  handler: handleQrLoginStart,
});

app.http('authQrLoginInspect', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'auth/qr-login/{token}',
  handler: handleQrLoginInspect,
});

app.http('authQrLoginApprove', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/qr-login/approve',
  handler: handleQrLoginApprove,
});

app.http('authQrLoginPoll', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/qr-login/poll',
  handler: handleQrLoginPoll,
});

app.http('authLogin', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/login',
  handler: handleLogin,
});

app.http('authLogout', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/logout',
  handler: handleLogout,
});

app.http('authMe', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'auth/me',
  handler: handleMe,
});

app.http('authAdminOverview', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'auth/admin/overview',
  handler: handleAdminOverview,
});

app.http('authCreateInvite', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/invites',
  handler: handleCreateInvite,
});

app.http('authInspectInvite', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'auth/invites/{token}',
  handler: handleInspectInvite,
});

app.http('authPasskeyRegisterOptions', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/passkey/register/options',
  handler: handlePasskeyRegisterOptions,
});

app.http('authPasskeyRegisterVerify', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/passkey/register/verify',
  handler: handlePasskeyRegisterVerify,
});

app.http('authPasskeyLoginOptions', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/passkey/login/options',
  handler: handlePasskeyLoginOptions,
});

app.http('authPasskeyLoginVerify', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'auth/passkey/login/verify',
  handler: handlePasskeyLoginVerify,
});

app.http('authDeletePasskey', {
  methods: ['DELETE'],
  authLevel: 'anonymous',
  route: 'auth/passkeys/{credentialId}',
  handler: handleDeletePasskey,
});

module.exports = {
  handleToolkitCatalog,
  handleLogin,
  handleLogout,
  handleMe,
  handleAdminOverview,
  handleCreateInvite,
  handleInspectInvite,
  handlePasskeyRegisterOptions,
  handlePasskeyRegisterVerify,
  handlePasskeyLoginOptions,
  handlePasskeyLoginVerify,
  handleDeletePasskey,
  handleQrLoginStart,
  handleQrLoginInspect,
  handleQrLoginApprove,
  handleQrLoginPoll,
};

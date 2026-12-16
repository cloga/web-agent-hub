'use strict';

const crypto = require('node:crypto');
const { PROJECT_COORDINATOR_ROLE, ROLES, defaultApprovalPolicyForRole, sanitizeId } = require('./protocol');
const { allowDevDefaults, isDeployed } = require('./deploymentEnvironment');

const COOKIE_NAME = 'hub_session';
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySecret(candidate, configured) {
  if (!candidate || !configured) return false;
  const trimmed = String(configured).trim();
  if (trimmed.startsWith('sha256:')) {
    const expectedHex = trimmed.slice('sha256:'.length).toLowerCase();
    return timingSafeEqualHex(sha256Hex(candidate), expectedHex);
  }
  return timingSafeEqualHex(sha256Hex(candidate), sha256Hex(trimmed));
}

function getSessionSecret(env = process.env) {
  const dev = allowDevDefaults(env);
  const secret = String(env.HUB_SESSION_SECRET || '').trim();
  if (secret.length >= 16) return secret;
  if (dev) {
    return 'dev-only-insecure-session-secret-change-me';
  }
  throw new Error('HUB_SESSION_SECRET is not configured (minimum 16 characters required).');
}

function loadMembers(env = process.env) {
  const dev = allowDevDefaults(env);
  const raw = String(env.HUB_MEMBERS_JSON || '').trim();
  const ownerGithub = String(env.HUB_OWNER_GITHUB_LOGIN || '').trim();
  const ownerDisplayName = String(env.HUB_OWNER_DISPLAY_NAME || '').trim() || 'Owner';
  const memberPreset = String(env.HUB_MEMBER_PRESET || '').trim().toLowerCase();
  let parsed = [];
  if (raw) {
    parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('HUB_MEMBERS_JSON must be a JSON array.');
    }
  } else if (dev) {
    parsed = [
      {
        memberId: 'owner',
        displayName: ownerDisplayName,
        role: ROLES.OWNER,
        passcode: 'owner-dev',
        allowedHosts: ['*'],
        workspaceKey: 'owner',
      },
      {
        memberId: 'wife',
        displayName: 'Member',
        role: ROLES.FAMILY,
        passcode: 'wife-dev',
        allowedHosts: ['home-pc'],
        workspaceKey: 'wife',
      },
      {
        memberId: 'kid',
        displayName: 'Guest',
        role: ROLES.KID,
        passcode: 'kid-dev',
        allowedHosts: ['home-pc'],
        workspaceKey: 'kid',
      },
    ];
  } else if (ownerGithub) {
    if (memberPreset === 'owner' || memberPreset === 'owner-only') {
      parsed = [
        {
          memberId: 'owner',
          displayName: ownerDisplayName,
          role: ROLES.OWNER,
          allowedHosts: ['*'],
          workspaceKey: 'owner',
        },
      ];
    } else {
      parsed = [
        {
          memberId: 'owner',
          displayName: ownerDisplayName,
          role: ROLES.OWNER,
          allowedHosts: ['*'],
          workspaceKey: 'owner',
        },
        {
          memberId: 'wife',
          displayName: 'Member',
          role: ROLES.FAMILY,
          allowedHosts: ['home-pc'],
          workspaceKey: 'wife',
        },
        {
          memberId: 'kid',
          displayName: 'Guest',
          role: ROLES.KID,
          allowedHosts: ['home-pc'],
          workspaceKey: 'kid',
          systemPromptHint: 'Use a gentle, clear, step-by-step tutoring tone and guide thinking before giving hints.',
        },
      ];
    }
  }

  return parsed
    .map((m) => {
      const memberId = sanitizeId(m.memberId || m.id);
      if (!memberId) return null;
      const role = Object.values(ROLES).includes(m.role) ? m.role : ROLES.FAMILY;
      return {
        memberId,
        displayName: String(m.displayName || memberId).slice(0, 40),
        role,
        passcode: String(m.passcode || ''),
        allowedHosts: Array.isArray(m.allowedHosts) ? m.allowedHosts.map(String) : ['home-pc'],
        workspaceKey: sanitizeId(m.workspaceKey || memberId, memberId),
        approvalPolicy: m.approvalPolicy || defaultApprovalPolicyForRole(role),
        systemPromptHint: String(m.systemPromptHint || '').slice(0, 1000),
      };
    })
    .filter(Boolean);
}

function loadHostTokens(env = process.env) {
  const dev = allowDevDefaults(env);
  const raw = String(env.HUB_HOST_TOKENS_JSON || '').trim();
  if (!raw) {
    if (dev) {
      return { 'home-pc': 'host-dev-token' };
    }
    return {};
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('HUB_HOST_TOKENS_JSON must be a JSON object mapping hostId to token.');
  }
  return parsed;
}

function toPublicMember(member) {
  return {
    memberId: member.memberId,
    displayName: member.displayName,
    role: member.role,
    allowedHosts: member.allowedHosts,
    workspaceKey: member.workspaceKey,
    approvalPolicy: member.approvalPolicy,
  };
}

function findMemberById(memberId, env = process.env) {
  const id = sanitizeId(memberId);
  if (!id) return null;
  const members = loadMembers(env);
  return members.find((m) => m && m.memberId === id) || null;
}

function canMemberAccessHost(member, hostId) {
  if (!member || !hostId) return false;
  if (member.role === ROLES.OWNER) return true;
  return member.allowedHosts.includes('*') || member.allowedHosts.includes(hostId);
}

function canMemberAccessAgentNode(member, hostId, agentNode = null) {
  if (!member || !hostId) return false;
  if (member.role === ROLES.OWNER) return true;
  if (agentNode && Array.isArray(agentNode.allowedMembers)) {
    return agentNode.allowedMembers.includes('*') || agentNode.allowedMembers.includes(member.memberId);
  }
  return canMemberAccessHost(member, hostId);
}

function canMemberDispatchHost(member, hostId, hostInfo, nodeMap) {
  if (!member || !hostId) return { allowed: false, reason: '缺少发起人身份' };
  const node = nodeMap?.get(hostId);
  if (!canMemberAccessAgentNode(member, hostId, node)) {
    return { allowed: false, reason: '无权访问该节点' };
  }
  const hidden = member.role !== ROLES.OWNER ? node?.hiddenWorkspaces?.[member.memberId] : null;
  if (hostInfo?.workspaceId && Array.isArray(hidden) && hidden.includes(hostInfo.workspaceId)) {
    return { allowed: false, reason: '无权访问该节点配置的工作目录' };
  }
  return { allowed: true, reason: '' };
}

function canMemberAccessSession(member, session, agentNode = null, nodeMap = null) {
  if (!member || !session) return false;
  if (session.sessionRole === PROJECT_COORDINATOR_ROLE) return member.memberId === session.memberId && member.role === ROLES.OWNER;
  if (member.role === ROLES.OWNER) return true;
  if (session.kind === 'room') {
    const participants = Array.isArray(session.participants) ? session.participants : [];
    if (participants.length === 0) return session.memberId === member.memberId;
    const cfgs = (session.participantConfigs && typeof session.participantConfigs === 'object')
      ? session.participantConfigs
      : {};
    return participants.every((pid) => {
      const cfg = cfgs[pid];
      const hid = (cfg && typeof cfg === 'object' && cfg.hostId) ? String(cfg.hostId) : pid;
      const node = (nodeMap && typeof nodeMap.get === 'function' ? nodeMap.get(hid) : null)
        || (hid === session.hostId ? agentNode : null);
      return canMemberAccessAgentNode(member, hid, node);
    });
  }
  if (!canMemberAccessAgentNode(member, session.hostId, agentNode)) return false;
  const hiddenMap = (agentNode && agentNode.hiddenWorkspaces && typeof agentNode.hiddenWorkspaces === 'object')
    ? agentNode.hiddenWorkspaces
    : {};
  const hiddenForMember = Array.isArray(hiddenMap[member.memberId]) ? hiddenMap[member.memberId] : [];
  if (session.workspaceId && hiddenForMember.includes(session.workspaceId)) {
    return false;
  }
  return true;
}

function signSessionToken(memberId, env = process.env, ttlSec = DEFAULT_SESSION_TTL_SEC) {
  const secret = getSessionSecret(env);
  const payload = {
    sub: memberId,
    exp: Math.floor(Date.now() / 1000) + ttlSec,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifySessionToken(token, env = process.env) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  let secret;
  try {
    secret = getSessionSecret(env);
  } catch {
    return null;
  }
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  if (!timingSafeEqualHex(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.sub || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function getHeader(request, name) {
  if (!request || !request.headers) return '';
  if (typeof request.headers.get === 'function') {
    return request.headers.get(name) || '';
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(request.headers)) {
    if (k.toLowerCase() === lower) return String(v || '');
  }
  return '';
}

function parseSwaClientPrincipal(request) {
  const header = getHeader(request, 'x-ms-client-principal');
  if (!header) return null;
  try {
    const decoded = Buffer.from(header, 'base64').toString('utf8');
    const principal = JSON.parse(decoded);
    if (!principal || typeof principal !== 'object') return null;
    return principal;
  } catch {
    return null;
  }
}

function swaPrincipalEnabled(env) {
  return env.HUB_TRUST_SWA_PRINCIPAL === '1'
    || (!isDeployed(env) && (env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT)));
}

function authenticateSwaGitHubOwner(request, env = process.env) {
  const ownerLogin = String(env.HUB_OWNER_GITHUB_LOGIN || '').trim().toLowerCase();
  if (!ownerLogin || !swaPrincipalEnabled(env)) return null;
  const principal = parseSwaClientPrincipal(request);
  if (!principal || principal.identityProvider !== 'github') return null;
  if (typeof principal.userId !== 'string' || !principal.userId.trim()) return null;
  if (!Array.isArray(principal.userRoles) || !principal.userRoles.includes('authenticated')) return null;
  if (typeof principal.userDetails !== 'string' || principal.userDetails.trim().toLowerCase() !== ownerLogin) return null;

  const members = loadMembers(env);
  const explicitOwner = members.find((m) => m.role === ROLES.OWNER);
  if (explicitOwner) return explicitOwner;
  return {
    memberId: 'owner',
    displayName: String(env.HUB_OWNER_DISPLAY_NAME || '').trim() || 'Owner',
    role: ROLES.OWNER,
    passcode: '',
    allowedHosts: ['*'],
    workspaceKey: 'owner',
    approvalPolicy: defaultApprovalPolicyForRole(ROLES.OWNER),
    systemPromptHint: '',
  };
}

function authenticateMemberWithMethod(request, env = process.env) {
  allowDevDefaults(env);
  const cookies = parseCookies(getHeader(request, 'cookie'));
  const token = cookies[COOKIE_NAME];
  const payload = verifySessionToken(token, env);
  if (payload) {
    const members = loadMembers(env);
    const member = members.find((m) => m.memberId === payload.sub);
    if (member) {
      return { member, authMethod: 'cookie' };
    }
  }
  const ghOwner = authenticateSwaGitHubOwner(request, env);
  if (ghOwner) {
    return { member: ghOwner, authMethod: 'github' };
  }
  return { member: null, authMethod: null };
}

function authenticateMemberRequest(request, env = process.env) {
  return authenticateMemberWithMethod(request, env).member;
}

function getAuthConfig(env = process.env) {
  const members = loadMembers(env);
  const githubOwnerEnabled = swaPrincipalEnabled(env) && Boolean(String(env.HUB_OWNER_GITHUB_LOGIN || '').trim());
  const passcodeEnabled = members.some((m) => Boolean(m.passcode));
  return {
    githubOwnerEnabled,
    passkeyEnabled: true,
    passcodeEnabled,
  };
}

function getHostTokenFromRequest(request) {
  const custom = getHeader(request, 'x-hub-host-token').trim();
  if (custom) return custom;
  const authHeader = getHeader(request, 'authorization');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function authenticateHostRequest(request, env = process.env) {
  const token = getHostTokenFromRequest(request);
  if (!token) return null;
  const explicitHostId = sanitizeId(getHeader(request, 'x-hub-host-id'));
  const hostTokens = loadHostTokens(env);
  if (explicitHostId) {
    const configured = hostTokens[explicitHostId];
    if (configured && verifySecret(token, configured)) {
      return { hostId: explicitHostId };
    }
    return null;
  }
  for (const [hostId, configured] of Object.entries(hostTokens)) {
    if (verifySecret(token, configured)) {
      return { hostId: sanitizeId(hostId) };
    }
  }
  return null;
}

async function authenticateHostRequestAsync(request, store, env = process.env) {
  const envMatch = authenticateHostRequest(request, env);
  if (envMatch) return envMatch;

  if (!store || typeof store.getAgentNode !== 'function') return null;
  const token = getHostTokenFromRequest(request);
  if (!token) return null;

  const explicitHostId = sanitizeId(getHeader(request, 'x-hub-host-id'));
  if (explicitHostId) {
    const node = await store.getAgentNode(explicitHostId);
    if (node && node.tokenHash && verifySecret(token, node.tokenHash)) {
      return { hostId: node.agentId, agentNode: node };
    }
    return null;
  }
  const nodes = await store.listAgentNodes();
  for (const node of nodes) {
    if (node.tokenHash && verifySecret(token, node.tokenHash)) {
      return { hostId: node.agentId, agentNode: node };
    }
  }
  return null;
}

function authenticateLogin(passcode, memberIdHint = '', env = process.env) {
  const members = loadMembers(env);
  const hint = sanitizeId(memberIdHint);
  const candidates = hint ? members.filter((m) => m.memberId === hint) : members;
  for (const member of candidates) {
    if (verifySecret(passcode, member.passcode)) {
      return member;
    }
  }
  return null;
}

function buildSessionCookie(token, { secure = true, maxAge = DEFAULT_SESSION_TTL_SEC } = {}) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearSessionCookie({ secure = true } = {}) {
  return buildSessionCookie('', { secure, maxAge: 0 });
}

function isSecureRequest(request) {
  const host = getHeader(request, 'host').toLowerCase();
  const proto = getHeader(request, 'x-forwarded-proto').toLowerCase();
  if (proto === 'https') return true;
  if (host.startsWith('localhost') || host.startsWith('127.0.0.1')) return false;
  return true;
}

module.exports = {
  COOKIE_NAME,
  sha256Hex,
  verifySecret,
  loadMembers,
  findMemberById,
  loadHostTokens,
  toPublicMember,
  canMemberAccessHost,
  canMemberAccessAgentNode,
  canMemberDispatchHost,
  canMemberAccessSession,
  signSessionToken,
  verifySessionToken,
  parseSwaClientPrincipal,
  authenticateSwaGitHubOwner,
  authenticateMemberWithMethod,
  authenticateMemberRequest,
  authenticateHostRequest,
  authenticateHostRequestAsync,
  authenticateLogin,
  getAuthConfig,
  buildSessionCookie,
  buildClearSessionCookie,
  isSecureRequest,
};

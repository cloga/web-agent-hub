'use strict';

const { ROLES, PROJECT_COORDINATOR_ROLE, sanitizeId } = require('./protocol');
const { isHostOnline } = require('./hostCapacity');
const { matchWorkspaceForRepo, resolveParticipantHostId } = require('./groupChat');

async function loadNodeAndHostMaps(store) {
  const [hosts, agentNodes] = await Promise.all([
    typeof store.listHosts === 'function' ? store.listHosts() : [],
    typeof store.listAgentNodes === 'function' ? store.listAgentNodes() : [],
  ]);
  const hostMap = new Map((hosts || []).map((h) => [h.hostId, h]));
  const nodeMap = new Map((agentNodes || []).map((n) => [n.agentId, n]));
  return { hostMap, nodeMap };
}

function canUseSingleHostLookup(session) {
  return Boolean(
    session
    && session.kind !== 'room'
    && !session.isSuperMaster
    && session.sessionRole !== PROJECT_COORDINATOR_ROLE
    && sanitizeId(session.hostId),
  );
}

async function loadNodeAndHostMapsForHost(store, hostId) {
  const safeHostId = sanitizeId(hostId);
  if (!safeHostId) return { hostMap: new Map(), nodeMap: new Map() };
  const [host, agentNode] = await Promise.all([
    typeof store.getHost === 'function'
      ? store.getHost(safeHostId)
      : (typeof store.listHosts === 'function'
        ? store.listHosts().then((hosts) => (hosts || []).find((h) => h && h.hostId === safeHostId) || null)
        : null),
    typeof store.getAgentNode === 'function'
      ? store.getAgentNode(safeHostId)
      : (typeof store.listAgentNodes === 'function'
        ? store.listAgentNodes().then((nodes) => (nodes || []).find((n) => n && n.agentId === safeHostId) || null)
        : null),
  ]);
  const hostMap = new Map();
  const nodeMap = new Map();
  if (host && host.hostId) hostMap.set(host.hostId, host);
  if (agentNode && agentNode.agentId) nodeMap.set(agentNode.agentId, agentNode);
  return { hostMap, nodeMap };
}

async function loadNodeAndHostMapsForSession(store, session) {
  if (canUseSingleHostLookup(session)) {
    return loadNodeAndHostMapsForHost(store, session.hostId);
  }
  return loadNodeAndHostMaps(store);
}

function buildParticipantInfos(participants, hostMap, nodeMap, participantConfigs = {}, {
  projectRepo = null,
  toolkits = [],
  member = null,
} = {}) {
  const cfgs = (participantConfigs && typeof participantConfigs === 'object') ? participantConfigs : {};
  const isOwner = Boolean(member && member.role === ROLES.OWNER);
  const boundRepoKey = (projectRepo && typeof projectRepo === 'object' && projectRepo.repo)
    ? String(projectRepo.repo).trim().toLowerCase()
    : '';
  const tkList = Array.isArray(toolkits) ? toolkits : [];
  const pList = Array.isArray(participants) ? participants : [];
  const hostCounts = new Map();
  for (const pid of pList) {
    const hid = resolveParticipantHostId(pid, cfgs);
    if (hid) hostCounts.set(hid, (hostCounts.get(hid) || 0) + 1);
  }

  return pList.map((pid) => {
    const cfg = (cfgs[pid] && typeof cfgs[pid] === 'object') ? cfgs[pid] : {};
    const hid = resolveParticipantHostId(pid, cfgs);
    const h = hostMap.get(hid) || null;
    const n = nodeMap.get(hid) || null;
    const tree = (h && Array.isArray(h.workspaceTree)) ? h.workspaceTree : [];
    const hiddenMap = (n && n.hiddenWorkspaces && typeof n.hiddenWorkspaces === 'object') ? n.hiddenWorkspaces : {};
    const hiddenForMember = (!isOwner && member && Array.isArray(hiddenMap[member.memberId]))
      ? hiddenMap[member.memberId]
      : [];

    let workspaceId = cfg.workspaceId || '';
    let workspacePath = cfg.workspacePath || '';
    let workspaceTitle = cfg.workspaceTitle || '';
    let repoStatus = '';
    let matchedGit = null;

    if (boundRepoKey) {
      const match = matchWorkspaceForRepo(tree, boundRepoKey, {
        preferredWorkspaceId: workspaceId,
        hiddenWorkspaceIds: hiddenForMember,
      });
      if (match.status === 'ready' && match.matched) {
        workspaceId = String(match.matched.workspaceId || '');
        workspacePath = String(match.matched.path || '');
        workspaceTitle = String(match.matched.title || '');
        repoStatus = 'ready';
        matchedGit = match.matched.git || null;
      } else if (match.status === 'ambiguous') {
        workspaceId = '';
        workspacePath = '';
        workspaceTitle = '';
        repoStatus = 'ambiguous';
      } else if (!isHostOnline(h) && cfg.matchedRepo === boundRepoKey && cfg.workspacePath) {
        repoStatus = 'offline';
      } else {
        workspaceId = '';
        workspacePath = '';
        workspaceTitle = '';
        repoStatus = isHostOnline(h) ? 'needs_init' : 'offline';
      }
    }

    const toolkitStatuses = tkList.map((tk) => {
      if (!tk || !tk.repo) return null;
      const m = matchWorkspaceForRepo(tree, tk.repo, { hiddenWorkspaceIds: hiddenForMember });
      if (m.status === 'ready' && m.matched) {
        return {
          id: tk.id,
          name: tk.name || tk.id,
          repo: tk.repo,
          status: 'ready',
          workspacePath: m.matched.path || '',
          git: m.matched.git || null,
        };
      }
      return {
        id: tk.id,
        name: tk.name || tk.id,
        repo: tk.repo,
        status: isHostOnline(h) ? 'needs_init' : 'offline',
      };
    }).filter(Boolean);

    const hostDisplayName = (n && n.displayName) || (h && h.displayName) || hid;
    const displayName = (typeof cfg.displayName === 'string' && cfg.displayName.trim())
      ? cfg.displayName.trim()
      : hostDisplayName;
    const sameHostCount = hostCounts.get(hid) || 1;

    return {
      participantId: pid,
      hostId: hid,
      displayName,
      hostDisplayName,
      sameHostShared: sameHostCount > 1,
      sameHostCount,
      adapterType: (n && n.adapterType) || (h && h.adapterType) || 'dsh',
      machine: (h && h.machine) || '',
      model: cfg.model || '',
      workspaceId,
      workspacePath,
      workspaceTitle,
      ...(repoStatus ? { repoStatus } : {}),
      ...(matchedGit ? { matchedGit } : {}),
      ...(toolkitStatuses.length > 0 ? { toolkitStatuses } : {}),
      rolePrompt: cfg.rolePrompt || '',
      sessionEpoch: Number(cfg.sessionEpoch || 0),
    };
  });
}

function checkParticipantRepoDispatchReady(hostInfo, projectRepo) {
  if (!projectRepo || typeof projectRepo !== 'object' || !projectRepo.repo) {
    return { ready: true, reason: '' };
  }
  if (!hostInfo) {
    return { ready: false, reason: '未初始化项目仓库（需先在群设置中确认克隆）' };
  }
  if (hostInfo.repoStatus === 'ambiguous') {
    return { ready: false, reason: '命中多个同名工作区（需先在群设置中确认目录）' };
  }
  if (!hostInfo.workspacePath || hostInfo.repoStatus === 'needs_init') {
    return { ready: false, reason: '未初始化项目仓库（需先在群设置中确认克隆）' };
  }
  return { ready: true, reason: '' };
}

module.exports = {
  loadNodeAndHostMaps,
  canUseSingleHostLookup,
  loadNodeAndHostMapsForHost,
  loadNodeAndHostMapsForSession,
  buildParticipantInfos,
  checkParticipantRepoDispatchReady,
};

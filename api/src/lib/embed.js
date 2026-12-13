'use strict';
const { compareHostCapacity, normalizeHostCapacity, isHostExecutionHealthy } = require('./hostCapacity');

const { sanitizeId } = require('./protocol');
const { matchWorkspaceForRepo, normalizeGitRepoSpec } = require('./groupChat');

function normalizeAllowedOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s || s === '*') return '';
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  if (!parsed.hostname) return '';
  return parsed.origin;
}

function parseEmbedSites(rawJson) {
  const text = String(rawJson || '').trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('HUB_EMBED_SITES_JSON is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('HUB_EMBED_SITES_JSON must be a JSON object mapping siteId to site config.');
  }

  const sites = {};
  for (const [rawKey, entry] of Object.entries(parsed)) {
    const siteId = sanitizeId(rawKey).toLowerCase();
    if (!siteId || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;

    const rawOrigins = Array.isArray(entry.allowedOrigins) ? entry.allowedOrigins : [];
    const allowedOrigins = Array.from(
      new Set(rawOrigins.map(normalizeAllowedOrigin).filter(Boolean)),
    );
    if (allowedOrigins.length === 0) {
      throw new Error(`Embed site "${siteId}" must declare at least one valid http(s) allowedOrigins entry.`);
    }

    const rawRepo = String(entry.repo || '').trim();
    let repoSpec = null;
    try {
      repoSpec = normalizeGitRepoSpec(rawRepo);
    } catch (err) {
      throw new Error(`Embed site "${siteId}" has invalid repo "${rawRepo}": ${err.message}`);
    }
    if (!repoSpec || !repoSpec.repo) {
      throw new Error(`Embed site "${siteId}" must declare a valid repo (owner/name).`);
    }

    const defaultHostId = sanitizeId(entry.defaultHostId || '');
    const title = String(entry.title || siteId).trim().slice(0, 60) || siteId;
    const repoDisplay = rawRepo.includes('/') && !rawRepo.includes('://') && !rawRepo.startsWith('git@')
      ? rawRepo.replace(/\.git$/i, '')
      : repoSpec.repo;

    sites[siteId] = {
      siteId,
      title,
      repo: repoSpec.repo,
      repoDisplay,
      allowedOrigins,
      defaultHostId,
    };
  }
  return sites;
}

function loadEmbedSites(env = process.env) {
  return parseEmbedSites(env && env.HUB_EMBED_SITES_JSON);
}

function normalizePathKey(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function findMatchingWorkspaceForEmbed(workspaceTree, targetRepo) {
  const match = matchWorkspaceForRepo(workspaceTree, targetRepo);
  if (match.status === 'ready' && match.matched) {
    return { matched: match.matched, candidates: match.candidates };
  }
  if (match.status === 'ambiguous' && Array.isArray(match.candidates) && match.candidates.length > 0) {
    const repoKey = String(targetRepo || '').trim().toLowerCase();
    const gitMatched = match.candidates.find(
      (ws) => ws && ws.git && String(ws.git.repo || '').trim().toLowerCase() === repoKey,
    );
    return { matched: gitMatched || match.candidates[0], candidates: match.candidates };
  }
  return { matched: null, candidates: [] };
}

function buildEmbedSitePayload({
  site,
  mergedHosts = [],
  sessions = [],
  maxSessions = 100,
} = {}) {
  const matchedOnlineAgents = [];
  const repoWorkspaceKeys = new Set();
  const repoWorkspacePaths = new Set();
  const hostOnlineMap = new Map();
  const busyLocalSessionMap = new Map();

  let onlineHostCount = 0;
  let unhealthyMatchingHostCount = 0;

  for (const host of mergedHosts) {
    if (!host || !host.hostId) continue;
    const hostId = String(host.hostId);
    const isOnline = Boolean(host.online);
    hostOnlineMap.set(hostId, isOnline);
    if (isOnline) onlineHostCount += 1;

    const tree = Array.isArray(host.workspaceTree) ? host.workspaceTree : [];
    const { matched, candidates } = findMatchingWorkspaceForEmbed(tree, site.repo);

    for (const ws of candidates) {
      if (!ws || !ws.workspaceId) continue;
      repoWorkspaceKeys.add(`${hostId}::${String(ws.workspaceId)}`);
      const pKey = normalizePathKey(ws.path);
      if (pKey) repoWorkspacePaths.add(`${hostId}::${pKey}`);

      if (Array.isArray(ws.sessions)) {
        for (const localSess of ws.sessions) {
          if (!localSess || !localSess.sessionId) continue;
          busyLocalSessionMap.set(`${hostId}::${String(localSess.sessionId)}`, {
            busy: Boolean(localSess.busy),
            source: String(localSess.source || ''),
          });
        }
      }
    }

    const executionHealthy = isHostExecutionHealthy(host);
    if (isOnline && matched && !executionHealthy) unhealthyMatchingHostCount += 1;
    if (isOnline && matched && (executionHealthy || hostId === site.defaultHostId)) {
      matchedOnlineAgents.push({
        hostId,
        agentId: host.agentId || hostId,
        displayName: host.displayName || hostId,
        adapterType: host.adapterType || 'dsh',
        machine: host.machine || '',
        online: true,
        ...normalizeHostCapacity(host),
        models: Array.isArray(host.models) ? host.models : [],
        workspaceId: String(matched.workspaceId),
        workspaceTitle: String(matched.title || matched.workspaceId),
        workspacePath: String(matched.path || ''),
        git: matched.git || null,
        workspaceTree: candidates,
      });
    }
  }

  matchedOnlineAgents.sort((a, b) => {
    if (site.defaultHostId) {
      if (a.hostId === site.defaultHostId && b.hostId !== site.defaultHostId) return -1;
      if (b.hostId === site.defaultHostId && a.hostId !== site.defaultHostId) return 1;
    }
    return compareHostCapacity(a, b)
      || String(a.displayName || a.hostId).localeCompare(String(b.displayName || b.hostId));
  });

  const resolvedDefaultHostId = matchedOnlineAgents.some((a) => a.hostId === site.defaultHostId)
    ? site.defaultHostId
    : (matchedOnlineAgents[0] ? matchedOnlineAgents[0].hostId : '');

  let emptyReasonCode = '';
  let emptyReason = '';
  if (matchedOnlineAgents.length === 0) {
    if (onlineHostCount === 0) {
      emptyReasonCode = 'no_online_hosts';
      emptyReason = '当前没有在线宿主机，请先启动本地 Agent Worker。';
    } else if (unhealthyMatchingHostCount) {
      emptyReasonCode = 'no_healthy_hosts';
      emptyReason = '匹配仓库的在线宿主机当前不可执行，请恢复节点运行环境后重试。';
    } else {
      emptyReasonCode = 'no_matching_workspace';
      emptyReason = `当前 ${onlineHostCount} 台在线宿主机均未同步匹配仓库 ${site.repoDisplay} 的本地工作区（严格绑定，不会回退到其他目录）。`;
    }
  }

  const matchedSessions = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => {
      if (!s || !s.sessionId) return false;
      if (s.isSuperMaster || String(s.sessionRole || '').toLowerCase() === 'super_master') return false;
      if (s.kind === 'room') {
        try {
          return normalizeGitRepoSpec(s.projectRepo || s.repoSpec)?.repo === site.repo;
        } catch {
          return false;
        }
      }
      const hostId = String(s.hostId || '');
      if (!hostId) return false;
      const wsKey = s.workspaceId ? `${hostId}::${String(s.workspaceId)}` : '';
      const pathKey = s.workspacePath ? `${hostId}::${normalizePathKey(s.workspacePath)}` : '';
      return (wsKey && repoWorkspaceKeys.has(wsKey)) || (pathKey && repoWorkspacePaths.has(pathKey));
    })
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))
    .slice(0, maxSessions)
    .map((s) => {
      const hostId = String(s.hostId || '');
      const localMeta = (s.dshSessionId && busyLocalSessionMap.get(`${hostId}::${String(s.dshSessionId)}`))
        || busyLocalSessionMap.get(`${hostId}::${String(s.sessionId)}`)
        || null;
      return {
        ...s,
        kind: s.kind || 'single',
        sessionId: s.sessionId,
        title: s.title || '新对话',
        hostId,
        agentType: s.agentType || '',
        workspaceId: s.workspaceId || '',
        workspaceTitle: s.workspaceTitle || '',
        workspacePath: s.workspacePath || '',
        dshSessionId: s.dshSessionId || '',
        updatedAt: s.updatedAt || s.createdAt || '',
        createdAt: s.createdAt || '',
        hostOnline: Boolean(hostOnlineMap.get(hostId)),
        busy: Boolean(s.busy || (localMeta && localMeta.busy)),
        localSource: localMeta ? localMeta.source : '',
      };
    });

  return {
    site: {
      siteId: site.siteId,
      title: site.title,
      repo: site.repo,
      repoDisplay: site.repoDisplay,
      allowedOrigins: site.allowedOrigins,
      defaultHostId: resolvedDefaultHostId,
    },
    agents: matchedOnlineAgents,
    sessions: matchedSessions,
    emptyReasonCode,
    emptyReason,
  };
}

module.exports = {
  normalizeAllowedOrigin,
  parseEmbedSites,
  loadEmbedSites,
  findMatchingWorkspaceForEmbed,
  buildEmbedSitePayload,
};

'use strict';

const { createHash } = require('node:crypto');
const MAX_QUERIES = 8;
const PATH_COMPONENT = /^(?![ .]+$)(?!.*[ .]$)[^<>:"|?*\x00-\x1f]+$/u;
const REPO = /^(?:[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i;

function validateWorkspaceQueries(body) {
  if (!Object.hasOwn(body, 'workspaceQueries')) return { ok: true, queries: [] };
  if (body.projectRepo || body.workspaceId || body.requiredMcp || !Array.isArray(body.workspaceQueries)
    || !body.workspaceQueries.length || body.workspaceQueries.length > MAX_QUERIES) return { ok: false };
  const queries = [];
  for (const q of body.workspaceQueries) {
    if (!q || typeof q !== 'object' || Array.isArray(q) || !Array.isArray(q.paths)
      || !q.paths.length || q.paths.length > 12) return { ok: false };
    const { projectRepo = '', workspaceId = '', question } = q;
    if (typeof projectRepo !== 'string' || (projectRepo && (!REPO.test(projectRepo) || projectRepo.length > 160))
      || typeof workspaceId !== 'string' || workspaceId.length > 256 || /[\x00-\x1f]/.test(workspaceId)
      || (!workspaceId && !projectRepo)
      || typeof question !== 'string' || !question.trim()
      || q.paths.some((p) => typeof p !== 'string' || p.length > 512
        || (p !== '.' && !p.split(/[\\/]/).every((part) => PATH_COMPONENT.test(part))))) return { ok: false };
    queries.push({ projectRepo, workspaceId, question: question.trim(), paths: [...new Set(q.paths)] });
  }
  return { ok: true, queries };
}

function workspaceFingerprint(ws) {
  return createHash('sha256').update(JSON.stringify([String(ws.workspaceId), ws.path, String(ws.git?.repo || '').toLowerCase()])).digest('hex');
}

function selectAskWorkspaceRoutes(queries, catalog) {
  const scopes = new Map();
  for (const query of queries) {
    const repo = query.projectRepo.toLowerCase();
    const candidates = catalog.filter(({ workspace }) => {
      if (query.workspaceId && String(workspace.workspaceId) !== query.workspaceId) return false;
      const actual = String(workspace.git?.repo || '').toLowerCase();
      return !repo || actual === repo || (!repo.includes('/') && actual.split('/').at(-1) === repo);
    });
    if (candidates.length !== 1) {
      return {
        ok: false,
        code: candidates.length ? 'ASK_WORKSPACE_AMBIGUOUS' : 'ASK_WORKSPACE_UNAVAILABLE',
        ...(candidates.length ? {
          workspaceMap: candidates.slice(0, MAX_QUERIES).map(({ hostId, workspace }) => ({
            hostId, workspaceId: String(workspace.workspaceId), projectRepo: workspace.git?.repo || '',
          })),
        } : {}),
      };
    }
    const { hostId, workspace, supportsScope, online } = candidates[0];
    if (online === false) return { ok: false, code: 'ASK_WORKSPACE_UNAVAILABLE' };
    if (!supportsScope) return { ok: false, code: 'ASK_WORKSPACE_SCOPE_UNSUPPORTED' };
    const routes = scopes.get(hostId) || [];
    if (routes.some((route) => route.workspaceId === workspace.workspaceId)) {
      return { ok: false, code: 'ASK_WORKSPACE_DUPLICATE' };
    }
    scopes.set(hostId, [...routes, {
      workspaceId: String(workspace.workspaceId),
      projectRepo: workspace.git?.repo || '',
      fingerprint: workspaceFingerprint(workspace),
      paths: query.paths,
      question: query.question,
    }]);
  }
  return { ok: true, scopes };
}

module.exports = { validateWorkspaceQueries, workspaceFingerprint, selectAskWorkspaceRoutes };

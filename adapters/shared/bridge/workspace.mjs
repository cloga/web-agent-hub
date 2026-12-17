import { realpathSync } from 'node:fs';
import { materializeAttachments, resolveAuthorizedLocalFile, uploadDeliverables } from '../attachments.mjs';
import { clearGitInspectCache, mapWithConcurrency, normalizeGitRepoInput } from '../gitRepo.mjs';
import { hasGitWorkspace } from '../hostPreflight.mjs';
import { hasWorkspaceGitMarker } from '../hostTelemetry.mjs';
import { resolveMemberWorkspace } from '../policy.mjs';

export const workspaceMethods = {
  async _computeContext(payload, workspaceDir) {
    if (!payload.computeSelection) return {};
    if (this.adapterType !== 'copilot-cli' || this.runner?.computeRoutingCapable !== true) {
      throw Object.assign(new Error('This host cannot enforce scoped Copilot compute.'), {
        code: 'COPILOT_COMPUTE_CONFLICT', computeConflict: { axis: 'account', reason: 'unsupported_runtime' },
        failurePhase: 'pre_start', zeroSideEffect: true,
      });
    }
    const resolved = realpathSync(workspaceDir);
    let computeRepo = null;
    if (hasGitWorkspace(resolved)) {
      const workspace = await this.inspectGitWorkspace(resolved, { cacheTtlMs: 0, probeSsh: async () => '' });
      computeRepo = workspace?.remoteHost === 'github.com' && workspace?.repo
        ? workspace.repo.toLowerCase() : undefined;
    }
    const requestedRepo = payload.githubContext?.repo || payload.projectRepo?.repo || payload.projectRepo;
    if (requestedRepo && normalizeGitRepoInput(requestedRepo).repo?.toLowerCase() !== computeRepo) computeRepo = undefined;
    return { computeSelection: payload.computeSelection, computeRepo, workspaceDir: resolved,
      computeIsSuperMaster: payload.isSuperMaster === true };
  },

  _invalidateWorkspaceTreeCache() {
    this._workspaceTreeCache = null;
  },

  async _getCachedWorkspaceTree({ forceFresh = false } = {}) {
    const fn = this.getWorkspaceTree;
    if (typeof fn !== 'function') return [];
    const ttl = this.workspaceTreeCacheTtlMs;
    const cached = this._workspaceTreeCache;
    if (!forceFresh && ttl > 0 && cached && cached.fn === fn && (Date.now() - cached.at) < ttl) {
      return cached.value;
    }
    if (!forceFresh && this._workspaceTreeInFlight && this._workspaceTreeInFlight.fn === fn) {
      return this._workspaceTreeInFlight.promise;
    }
    const promise = Promise.resolve()
      .then(() => fn())
      .then(async (tree) => {
        const list = await mapWithConcurrency(tree, 4, async (ws) => {
          if (!ws?.path || ws.git || ws.managed === true) return ws;
          try {
            return await hasWorkspaceGitMarker(ws.path) ? { ...ws, gitWorkspace: true } : ws;
          } catch {
            this.logger.warn('[web-agent-hub] Could not check a workspace Git marker.');
            return ws;
          }
        });
        if (this.getWorkspaceTree === fn && ttl > 0) {
          this._workspaceTreeCache = { fn, at: Date.now(), value: list };
        }
        return list;
      });
    const entry = { fn, promise };
    this._workspaceTreeInFlight = entry;
    try {
      return await promise;
    } finally {
      if (this._workspaceTreeInFlight === entry) this._workspaceTreeInFlight = null;
    }
  },

  _invalidateGitWorkspaceReadiness() {
    clearGitInspectCache();
    if (this._lastWorkspaceTree) this._lastWorkspaceTree = this._lastWorkspaceTree.map(({ git, ...ws }) => ws);
  },

  _readToolchainReadiness(githubAuth, refreshGitHub = false) {
    const profiles = githubAuth.profiles.map(({ profileId, status, login }) => [profileId, status, login])
      .sort(([a], [b]) => a.localeCompare(b));
    const authSignature = JSON.stringify([githubAuth.cliAvailable,
      Boolean(githubAuth.cliUpgradeRequired), Boolean(githubAuth.probeTimedOut),
      profiles.filter(([, status]) => status !== 'auth_required')]);
    const readiness = this.getToolchains?.(this.logger, { refreshGitHub, authSignature, onReady: () => this._queueGitHubHeartbeat() });
    const gitAuthEvidence = JSON.stringify([readiness?.gh, readiness?.ghPrOwners, readiness?.ghActiveProfiles, authSignature, profiles]);
    if (refreshGitHub || this._gitAuthEvidence !== gitAuthEvidence) {
      this._gitAuthEvidence = gitAuthEvidence;
      this._invalidateGitWorkspaceReadiness();
    }
    return { readiness, gitAuthEvidence };
  },

  async _materializeAttachments(attachments, workspaceDir, turnId) {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];
    return materializeAttachments({
      attachments: attachments.slice(0, 50),
      hubUrl: this.hubUrl,
      authHeaders: {
        'X-Hub-Host-Token': this.hostToken,
        'X-Hub-Host-Id': this.hostId,
      },
      workspaceDir,
      turnId,
      fetchImpl: this.fetchImpl,
      logger: this.logger,
    });
  },

  async _getAllowedDownloadRoots(member, sessionWorkspacePath = '') {
    const roots = [];
    const role = member && member.role ? String(member.role) : 'family';
    if (role === 'owner') {
      if (sessionWorkspacePath) roots.push(sessionWorkspacePath);
      if (this.workspacesBaseRoot) roots.push(this.workspacesBaseRoot);
      for (const p of Object.values(this.workspacesMap || {})) {
        if (typeof p === 'string' && p.trim()) roots.push(p);
      }
      if (this.getWorkspaceTree) {
        try {
          const tree = await this._getCachedWorkspaceTree();
          for (const ws of (Array.isArray(tree) ? tree : [])) {
            if (ws && typeof ws.path === 'string' && ws.path.trim()) {
              roots.push(ws.path);
            }
          }
        } catch {}
      }
      return roots;
    }

    try {
      const wsDir = resolveMemberWorkspace(
        (member && (member.workspaceKey || member.memberId)) || '',
        this.workspacesMap,
        this.workspacesBaseRoot,
      );
      if (wsDir) roots.push(wsDir);
    } catch {}
    return roots;
  },

  async _handleFileFetch(env) {
    const { sessionId, payload = {} } = env || {};
    const requestId = String(payload.requestId || '');
    const rawPath = String(payload.path || '').trim();
    const member = payload.member || { memberId: payload.memberId || 'owner', role: payload.role || 'family', workspaceKey: payload.workspaceKey || '' };
    if (!sessionId || !requestId) return;

    try {
      const allowedRoots = await this._getAllowedDownloadRoots(member, payload.workspacePath || '');
      const resolved = resolveAuthorizedLocalFile(rawPath, allowedRoots);
      const uploaded = await uploadDeliverables({
        files: [resolved],
        memberId: member.memberId || 'owner',
        hubUrl: this.hubUrl,
        authHeaders: {
          'X-Hub-Host-Token': this.hostToken,
          'X-Hub-Host-Id': this.hostId,
        },
        fetchImpl: this.fetchImpl,
        logger: this.logger,
      });
      if (!uploaded.length || !uploaded[0].url) {
        throw new Error('上传到云端存储失败，请稍后重试。');
      }
      this.publishToSession(sessionId, 'file.ready', '', {
        requestId,
        attachment: uploaded[0],
      });
    } catch (err) {
      this.publishToSession(sessionId, 'file.ready', '', {
        requestId,
        error: err && err.message ? err.message : '无法读取该文件。',
      });
    }
  },

  async _handleRepoInit(env) {
    const { sessionId, payload = {} } = env || {};
    const requestId = String(payload.requestId || '');
    const targetKind = String(payload.targetKind || 'project');
    const toolkitId = String(payload.toolkitId || '');
    if (!sessionId || !requestId) return;

    if (payload.confirm !== true) {
      this.publishToSession(sessionId, 'repo.init_result', '', {
        requestId,
        hostId: this.hostId,
        targetKind,
        toolkitId,
        ok: false,
        error: '缺少用户显式确认，已拒绝自动克隆。',
      });
      return;
    }

    try {
      const res = await this.cloneManagedRepoImpl({
        url: String(payload.url || ''),
        repo: String(payload.repo || ''),
        ref: String(payload.ref || ''),
        managedRoot: this.managedReposRoot,
      });
      this._invalidateWorkspaceTreeCache();
      await this.sendHeartbeat().catch(() => {});
      this.publishToSession(sessionId, 'repo.init_result', '', {
        requestId,
        hostId: this.hostId,
        targetKind,
        toolkitId,
        ok: true,
        alreadyExisted: Boolean(res && res.alreadyExisted),
        workspace: (res && res.workspace) || null,
      });
    } catch (err) {
      this.publishToSession(sessionId, 'repo.init_result', '', {
        requestId,
        hostId: this.hostId,
        targetKind,
        toolkitId,
        ok: false,
        error: err && err.message ? String(err.message).slice(0, 300) : '克隆仓库失败',
      });
    }
  },
};

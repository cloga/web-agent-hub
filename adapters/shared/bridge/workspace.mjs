import { decodeInlineImageAttachments, formatAttachmentPromptPrefix, materializeAttachments, resolveAuthorizedLocalFile, uploadDeliverables } from '../attachments.mjs';
import { filterInlineImageAttachments } from '../relay-inline-images.mjs';
import { annotateAzurePrompt } from '../azureAuth.mjs';
import { annotateGitHubPrompt, hasPossibleGitHubRepoBinding, resolveGitHubProfile, resolveGitHubProfileForRepo } from '../githubAuth.mjs';
import { clearGitInspectCache, inspectGitWorkspace, mapWithConcurrency, normalizeGitRepoInput } from '../gitRepo.mjs';
import { hasGitWorkspace } from '../hostPreflight.mjs';
import { hasWorkspaceGitMarker } from '../hostTelemetry.mjs';
import { buildVoiceLocalTimeContext } from '../localTime.mjs';
import { resolveMemberWorkspace } from '../policy.mjs';
import { isStackChanVoicePrompt } from '../toolGuards.mjs';

export const workspaceMethods = {
  _annotateTurnPrompt(promptText, payload, githubContext, { directChat = false, azureScoped = false, githubScoped = false } = {}) {
    const withAzure = annotateAzurePrompt(promptText, payload?.azureContext, {
      ...this.azurePromptOptions,
      environmentScoped: azureScoped,
    });
    const prompt = annotateGitHubPrompt(withAzure, githubContext, {
      ...this.githubPromptOptions,
      directChat,
      environmentScoped: githubScoped,
    });
    const isVoiceTurn = payload.voiceTurn === true || isStackChanVoicePrompt(payload.prompt);
    if (prompt && (isVoiceTurn || String(payload.phaseProfile || '').trim().toLowerCase() === 'stackchan')) {
      return `${buildVoiceLocalTimeContext({ env: process.env })}\n${prompt}`;
    }
    return prompt;
  },

  async _githubContextForTurn(payload, workspaceDir, sessionId, turnId, preflightContext) {
    if (preflightContext === null) return null;
    const bindings = payload.githubBindings ?? this.githubBindings;
    let repo = preflightContext?.repo || payload.githubContext?.repo || payload.projectRepo?.repo || payload.projectRepo || '';
    if (!repo && !preflightContext?.profileId && workspaceDir && this.workspaceMode === 'local') {
      if (!hasPossibleGitHubRepoBinding(bindings, this.githubPromptOptions)) return null;
      if (this.inspectGitWorkspace === inspectGitWorkspace && !hasGitWorkspace(workspaceDir)) return null;
      const workspace = await this.inspectGitWorkspace(workspaceDir, { identityOnly: true });
      if (workspace?.remoteHost && workspace.remoteHost !== 'github.com') return null;
      repo = workspace?.repo || '';
    }
    const profileId = preflightContext?.profileId
      || resolveGitHubProfileForRepo(repo, bindings, this.githubPromptOptions);
    if (!profileId) return null;
    repo = normalizeGitRepoInput(repo).repo;
    const configDir = preflightContext?.configDir
      || resolveGitHubProfile(profileId, { ...this.githubPromptOptions, create: profileId !== 'default' }).configDir;
    const cached = this.githubAuth.getCached().profiles.find((item) => item.profileId === profileId);
    const expectedLogin = cached?.login || '';
    if (typeof sessionId === 'string' && sessionId && sessionId.length <= 256) {
      // Network probes and card delivery must never delay ordinary/read-only conversation.
      void this._publishGitHubTurnAuthStatus({ sessionId, turnId, profileId, repo });
    }
    return { profileId, configDir, ...(repo ? { repo } : {}), ...(expectedLogin ? { login: expectedLogin } : {}) };
  },

  _invalidateWorkspaceTreeCache() {
    this._workspaceTreeCache = null;
    this._workspaceTreeInFlight = null;
    this._workspaceTreeDirty = true;
    this._workspaceTreeInvalidationGen = (this._workspaceTreeInvalidationGen || 0) + 1;
  },

  async _getCachedWorkspaceTree({ forceFresh = false, reuseInFlight = false } = {}) {
    const fn = this.getWorkspaceTree;
    if (typeof fn !== 'function') return [];
    const gen = this._workspaceTreeInvalidationGen || 0;
    const ttl = this.workspaceTreeCacheTtlMs;
    const cached = this._workspaceTreeCache;
    if (!forceFresh && ttl > 0 && cached && cached.fn === fn && cached.gen === gen && (Date.now() - cached.at) < ttl) {
      return cached.value;
    }
    if ((!forceFresh || reuseInFlight) && this._workspaceTreeInFlight
      && this._workspaceTreeInFlight.fn === fn && this._workspaceTreeInFlight.gen === gen) {
      return this._workspaceTreeInFlight.promise;
    }
    const promise = Promise.resolve()
      .then(() => fn())
      .then(async (tree) => {
        const list = this.workspaceMode !== 'local'
          ? (Array.isArray(tree) ? tree : [])
          : await mapWithConcurrency(tree, 4, async (ws) => {
            if (!ws?.path || ws.git || ws.managed === true) return ws;
            try {
              return await hasWorkspaceGitMarker(ws.path) ? { ...ws, gitWorkspace: true } : ws;
            } catch {
              this.logger.warn('[web-agent-hub] Could not check a workspace Git marker.');
              return ws;
            }
          });
        if (this.getWorkspaceTree === fn && ttl > 0 && (this._workspaceTreeInvalidationGen || 0) === gen) {
          this._workspaceTreeCache = { fn, gen, at: Date.now(), value: list };
        }
        return list;
      });
    const entry = { fn, gen, promise };
    this._workspaceTreeInFlight = entry;
    try {
      return await promise;
    } finally {
      if (this._workspaceTreeInFlight === entry) this._workspaceTreeInFlight = null;
    }
  },

  _refreshWorkspaceTreeBackground({ forceFresh = false } = {}) {
    const fn = this.getWorkspaceTree;
    if (typeof fn !== 'function') return Promise.resolve([]);
    const gen = this._workspaceTreeInvalidationGen || 0;
    return this._getCachedWorkspaceTree({ forceFresh, reuseInFlight: true })
      .then((list) => {
        const normalized = Array.isArray(list) ? list : [];
        if (this.getWorkspaceTree !== fn || (this._workspaceTreeInvalidationGen || 0) !== gen) {
          return null;
        }
        this._lastWorkspaceTree = normalized;
        this._lastWorkspaceTreeFn = fn;
        this._workspaceTreeSnapshotAt = Date.now();
        this._workspaceTreeDirty = false;
        if (this.workspaceMode === 'local') {
          this.hostTelemetry.setWorkspacePaths(normalized.map((ws) => ws?.path));
        }
        return normalized;
      })
      .catch((err) => {
        this.logger.warn('[web-agent-hub] getWorkspaceTree failed:', err?.message || err);
        if (this.getWorkspaceTree === fn && (this._workspaceTreeInvalidationGen || 0) === gen
          && Array.isArray(this._lastWorkspaceTree)) {
          this._lastWorkspaceTreeFn = fn;
          this._workspaceTreeDirty = false;
          this._workspaceTreeSnapshotAt = 0;
        }
        return null;
      });
  },

  _readWorkspaceTreeForHeartbeat(timeoutSentinel, deferredSentinel = timeoutSentinel) {
    const fn = this.getWorkspaceTree;
    if (typeof fn !== 'function') return Promise.resolve([]);
    const hasSnapshot = Array.isArray(this._lastWorkspaceTree)
      && this._lastWorkspaceTreeFn === fn
      && !this._workspaceTreeDirty;
    if (hasSnapshot) {
      if (Date.now() - (this._workspaceTreeSnapshotAt || 0) >= this.workspaceTreeRefreshIntervalMs) {
        this._refreshWorkspaceTreeBackground({ forceFresh: true }).catch(() => {});
      }
      return Promise.resolve(this._lastWorkspaceTree);
    }
    const gen = this._workspaceTreeInvalidationGen || 0;
    const inFlight = this._workspaceTreeInFlight;
    if (inFlight && inFlight.fn === fn && inFlight.gen === gen && inFlight.timedOut) {
      return Promise.resolve(deferredSentinel);
    }
    const waitMs = Math.min(this.heartbeatCollectTimeoutMs, this.workspaceTreeInitialWaitMs);
    const refresh = this._refreshWorkspaceTreeBackground({ forceFresh: true });
    const activeEntry = this._workspaceTreeInFlight;
    return this._withTimeout(refresh, waitMs, timeoutSentinel).then((result) => {
      if (result === timeoutSentinel && activeEntry && activeEntry.fn === fn && activeEntry.gen === gen) {
        activeEntry.timedOut = true;
      }
      return result;
    });
  },

  _startWorkspaceTreeRefreshTimer() {
    this._stopWorkspaceTreeRefreshTimer();
    if (typeof this.getWorkspaceTree !== 'function' || !(this.workspaceTreeRefreshIntervalMs > 0)) return;
    this._workspaceTreeTimer = setInterval(() => {
      if (!this.stopped && !this.draining) {
        this._refreshWorkspaceTreeBackground({ forceFresh: true }).catch(() => {});
      }
    }, this.workspaceTreeRefreshIntervalMs);
    this._workspaceTreeTimer.unref?.();
  },

  _stopWorkspaceTreeRefreshTimer() {
    if (this._workspaceTreeTimer) {
      clearInterval(this._workspaceTreeTimer);
      this._workspaceTreeTimer = null;
    }
  },

  _invalidateGitWorkspaceReadiness() {
    clearGitInspectCache();
    this._invalidateWorkspaceTreeCache();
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

  async _prepareSteerInput(payload, running, turnId, { steerDirect, steerCopilot, githubContext }) {
    const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const isRelayOnly = Boolean(this.relayOnly || running?.relayOnly || payload.relayOnly);
    let attachments = [];
    if (rawAttachments.length > 0) {
      if (this.workspaceMode === 'local' && !running?.workspaceDir) return null;
      attachments = await this._prepareTurnAttachments(rawAttachments, running.workspaceDir, turnId, {
        isRelayOnly, ordinaryDirectChat: steerDirect,
      });
      if (attachments.length === 0) return null;
    }
    const attachmentPrefix = formatAttachmentPromptPrefix(attachments);
    const userPrompt = String(payload.prompt || '').trim();
    const basePrompt = attachmentPrefix
      ? `${attachmentPrefix}${userPrompt || '请查看并处理以上上传的文件。'}`
      : userPrompt;
    const prompt = this._annotateTurnPrompt(basePrompt, payload, githubContext, {
      directChat: steerDirect, azureScoped: steerCopilot && Boolean(payload.azureContext),
      githubScoped: steerCopilot && Boolean(githubContext?.profileId !== 'default' && githubContext?.configDir),
    });
    return prompt ? { prompt, attachments } : null;
  },

  async _prepareTurnAttachments(rawAttachments, workspaceDir, turnId, { isRelayOnly = false, emitTool, ordinaryDirectChat = false } = {}) {
    const effective = isRelayOnly ? filterInlineImageAttachments(rawAttachments) : rawAttachments;
    if (effective.length > 0 && this.workspaceMode === 'local') {
      emitTool?.(isRelayOnly ? `宿主机已收到，正在写入 ${effective.length} 张中继图片…` : `宿主机已收到，正在下载 ${effective.length} 个附件…`);
    } else if (!ordinaryDirectChat) {
      emitTool?.('宿主机已收到，正在准备执行…');
    }
    if (this.workspaceMode === 'local') {
      return this._materializeAttachments(effective, workspaceDir, turnId, { inlineOnly: isRelayOnly });
    }
    return isRelayOnly ? decodeInlineImageAttachments(effective, { logger: this.logger }) : [];
  },

  async _materializeAttachments(attachments, workspaceDir, turnId, { inlineOnly = false } = {}) {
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
      inlineOnly,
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

    const isRelay = this._isRelaySession(sessionId, payload);
    if (this.workspaceMode !== 'local' || isRelay) {
      if (typeof this.fetchFile === 'function') {
        try {
          const result = await this.fetchFile({ sessionId, requestId, path: rawPath, member, payload });
          this.publishToSession(sessionId, 'file.ready', '', { requestId, ...(result || {}) });
        } catch (err) {
          this.publishToSession(sessionId, 'file.ready', '', {
            requestId,
            error: err && err.message ? err.message : 'Unable to fetch requested file.',
          });
        }
        return;
      }
      this.publishToSession(sessionId, 'file.ready', '', {
        requestId,
        error: isRelay
          ? 'File fetch to cloud storage is disabled in relay-only mode.'
          : 'Local file fetch is not supported in non-local workspace mode.',
      });
      return;
    }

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
        protocolVersion: this.negotiatedProtocol,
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

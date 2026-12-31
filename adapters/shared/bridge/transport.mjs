import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { resolveGitHubProfileForRepo } from '../githubAuth.mjs';
import { applyGitHubHttpsReadiness } from '../gitRepo.mjs';
import { ADO_PR_LIFECYCLE_CONTRACT_VERSION } from '../adoPr.mjs';
import { UNIFIED_PREMERGE_CONTRACT_VERSION } from '../premerge.mjs';
import { createWsLivenessController } from './wsLiveness.mjs';
import { sanitizeBroadcastTurnTelemetry } from './relayHistory.mjs';
import { detectHostOsInfo } from './host-telemetry.mjs';
import { applyNegotiatedProtocol, resolveClientProtocolVersion } from '../binaryProtocol.mjs';

export const DEFERRED_DRAINING_STEER_GRACE_MS = 8000;

export function buildReplyProvenanceTelemetry({ reasoningEffort, rawTel, result, isRoom, sameText }) {
  return {
    ...(reasoningEffort ? { requestedEffort: reasoningEffort } : {}),
    ...(!isRoom && rawTel?.configuredEffort ? { configuredEffort: rawTel.configuredEffort } : {}),
    ...(!isRoom && result?.configuredModel ? { configuredModel: result.configuredModel } : {}),
    ...(!isRoom && result?.responseEvidence && sameText ? { responseEvidence: result.responseEvidence } : {}),
  };
}

export function nativeContextReceiptFields(eligible, result) {
  if (!eligible) return {};
  const stats = result?.nativeCompaction;
  const hasStats = [stats?.count, stats?.failedCount].some((value) => Number.isSafeInteger(value) && value > 0);
  return {
    ...(result?.nativeContext === true ? { nativeContext: true } : {}),
    ...(hasStats ? { nativeCompaction: stats } : {}),
  };
}

function messageRetryAfterMs(headers) {
  const value = headers?.get?.('Retry-After')?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Math.min(10000, Number(value) * 1000);
  const date = /^[a-z]/i.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.min(10000, Math.max(0, date - Date.now())) : 0;
}

export const transportMethods = {
  _authHeaders() {
    return {
      'X-Hub-Host-Token': this.hostToken,
      'X-Hub-Host-Id': this.hostId,
      'Content-Type': 'application/json',
    };
  },

  _withTimeout(promise, timeoutMs, fallbackValue) {
    let timer = null;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  },

  _queueGitHubHeartbeat() {
    if (this.stopped) return;
    if (this._heartbeatInFlight) this._githubHeartbeatPending = true;
    else if (!this._githubHeartbeatImmediate) this._githubHeartbeatImmediate = setImmediate(() => {
      this._githubHeartbeatImmediate = null;
      if (this.stopped) return;
      if (this._heartbeatInFlight) this._githubHeartbeatPending = true;
      else this.sendHeartbeat().catch(() => this.logger.warn('[web-agent-hub] GitHub heartbeat refresh failed.'));
    }).unref?.();
  },

  _clearHeartbeatRetry() {
    if (this._heartbeatRetryTimer) { clearTimeout(this._heartbeatRetryTimer); this._heartbeatRetryTimer = null; }
  },

  _scheduleHeartbeatRetry() {
    if (this.stopped || this.draining || this._heartbeatRetryTimer || !(this.heartbeatRetryDelayMs > 0)) return;
    this._heartbeatRetryTimer = setTimeout(() => {
      this._heartbeatRetryTimer = null;
      if (!this.stopped && !this.draining) this.sendHeartbeat({ keepalive: true }).catch(() => {});
    }, this.heartbeatRetryDelayMs);
    this._heartbeatRetryTimer.unref?.();
  },

  _stopHeartbeatTimers() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    this._clearHeartbeatRetry();
    this._stopWorkspaceTreeRefreshTimer();
  },

  async sendHeartbeat({ keepalive = false } = {}) {
    this._notifyActiveSessions();
    if (!this.hubUrl || !this.hostToken || this._heartbeatInFlight) return;
    this._heartbeatInFlight = true;
    const TIMEOUT = Symbol('heartbeat-collect-timeout'), DEFERRED = Symbol('heartbeat-tree-deferred');
    try {
      const { gitAuthEvidence } = keepalive ? {} : this._readToolchainReadiness(this.githubAuth.getCached());
      const collect = (fn, ms, fb) => (fn ? this._withTimeout(Promise.resolve().then(() => fn()).catch(() => fb), ms, fb) : fb);
      const [modelsResult, treeResult, mcpResult, scheduledResult, controlPlaneResult, localSessionCountResult] = keepalive
        ? [this._lastHeartbeatModels || [], null, null, null, null, null]
        : await Promise.all([
          collect(this.getModels, this.heartbeatCollectTimeoutMs, []),
          this._readWorkspaceTreeForHeartbeat(TIMEOUT, DEFERRED),
          collect(this.getMcpServers, Math.min(this.heartbeatCollectTimeoutMs, 4000), null),
          collect(this.getScheduledTasks, Math.min(this.heartbeatCollectTimeoutMs, 4000), null),
          this.getControlPlaneInfo
            ? this._withTimeout(Promise.resolve().then(() => this.getControlPlaneInfo()).catch((err) => {
              this.logger.warn('[web-agent-hub] control-plane telemetry failed:', err?.message || err); return null;
            }), Math.min(this.heartbeatCollectTimeoutMs, 4000), TIMEOUT)
            : null,
          collect(this.getLocalSessionCount, 1500, null),
        ]);
      if (!keepalive && ((Array.isArray(modelsResult) && modelsResult.length > 0) || (Array.isArray(modelsResult?.models) && modelsResult.models.length > 0))) {
        this._lastHeartbeatModels = modelsResult;
      }

      let controlPlane;
      if (controlPlaneResult === TIMEOUT) {
        this.logger.warn('[web-agent-hub] control-plane telemetry timed out; sending heartbeat without it');
      } else if (controlPlaneResult) {
        const { runtimeMode, autoUpdateEnabled, skillBudget } = controlPlaneResult;
        if (['http-release', 'local-checkout'].includes(runtimeMode) && typeof autoUpdateEnabled === 'boolean') {
          controlPlane = { runtimeMode, autoUpdateEnabled };
          for (const key of ['supervisorAutoUpdateCapable', 'pendingSupervisorUpgrade', 'copilotAuthDeviceLogin', 'sdkAvailable']) {
            if (typeof controlPlaneResult[key] === 'boolean') controlPlane[key] = controlPlaneResult[key];
          }
          if (typeof controlPlaneResult.sdkStatus === 'string' && controlPlaneResult.sdkStatus.trim()) controlPlane.sdkStatus = controlPlaneResult.sdkStatus.trim().slice(0, 40);
          if (this.copilotAuth && controlPlane.copilotAuthDeviceLogin === undefined && this.copilotAuth.isSupported?.() === true) controlPlane.copilotAuthDeviceLogin = true;
          if (typeof controlPlaneResult.supervisorVersion === 'string' && /^\d+\.\d+\.\d+$/.test(controlPlaneResult.supervisorVersion)) controlPlane.supervisorVersion = controlPlaneResult.supervisorVersion.slice(0, 40);
          if (typeof controlPlaneResult.supervisorSha === 'string' && /^[a-f0-9]{12}$/.test(controlPlaneResult.supervisorSha)) controlPlane.supervisorSha = controlPlaneResult.supervisorSha;
          if (skillBudget !== undefined) {
            const { totalSkills, totalChars, budgetChars, exceeded } = skillBudget || {};
            if ([totalSkills, totalChars, budgetChars].every((value) => Number.isFinite(value) && value >= 0)
              && typeof exceeded === 'boolean') {
              controlPlane.skillBudget = { totalSkills, totalChars, budgetChars, exceeded };
            } else {
              this.logger.warn('[web-agent-hub] invalid skill-budget telemetry; omitting summary');
            }
          }
        } else {
          this.logger.warn('[web-agent-hub] invalid control-plane telemetry; omitting summary');
        }
      }

      const updateStatus = this.getUpdateStatus
        ? await Promise.resolve().then(() => this.getUpdateStatus()).catch(() => null)
        : null;
      const githubAuth = keepalive ? null : this.githubAuth.getCached();
      const { readiness, gitAuthEvidence: currentGitAuthEvidence } = keepalive ? {} : this._readToolchainReadiness(githubAuth);
      let ghActiveProfiles;
      if (!keepalive && this.getToolchains) {
        if (readiness || githubAuth.cliAvailable) {
          const { ghPrOwners, ghActiveProfiles: profiles, githubCheckedAt, probes: cachedProbes, ...toolchains } = readiness || {};
          let probes = cachedProbes;
          ghActiveProfiles = profiles;
          let owners = ghPrOwners;
          const newerCliEvidence = githubAuth.cliAvailable && (!readiness || githubCheckedAt < Date.parse(githubAuth.checkedAt));
          if (newerCliEvidence) {
            ghActiveProfiles = { ...profiles };
            const logins = new Map((owners || []).map((login) => [login.toLowerCase(), login]));
            for (const profile of githubAuth.profiles) {
              if (readiness && Date.parse(profile.checkedAt) <= githubCheckedAt) continue;
              if (profile.status === 'error') continue;
              const previous = ghActiveProfiles[profile.profileId];
              if (previous) logins.delete(previous.toLowerCase());
              ghActiveProfiles[profile.profileId] = profile.status === 'authenticated' ? profile.login : null;
            }
            for (const login of Object.values(ghActiveProfiles)) if (login) logins.set(login.toLowerCase(), login);
            owners = [...logins.values()].slice(0, 8);
            toolchains.gh = owners.length ? `auth:${owners[0]}` : 'unauth';
          }
          if ((newerCliEvidence || toolchains.gh?.startsWith('auth:')) && probes?.githubApi?.reason === 'gh_unavailable') {
            probes = { ...probes, githubApi: { ok: false, reason: 'github_probe_pending' } };
          }
          controlPlane = { ...controlPlane, toolchains, ...(probes ? { probes } : {}),
            ...(Array.isArray(owners) ? {
              ghPrOwners: owners,
              canCreatePr: owners.length > 0 && probes?.spawnPipe?.ok !== false && probes?.githubApi?.ok !== false,
            } : {}),
          };
        } else {
          controlPlane = { ...controlPlane };
        }
      }

      const nowIso = new Date().toISOString();
      if (Array.isArray(mcpResult)) {
        for (const item of mcpResult) {
          if (!item || typeof item !== 'object') continue;
          const sid = String(item.serverId || item.id || item.name || '').trim().toLowerCase();
          if (!sid) continue;
          const status = String(item.status || 'unknown').trim().toLowerCase();
          this._mcpServerCache.set(sid, {
            serverId: sid,
            displayName: String(item.displayName || item.name || sid).trim().slice(0, 60),
            status,
            authenticated: typeof item.authenticated === 'boolean' ? item.authenticated : status === 'connected',
            checkedAt: item.checkedAt || nowIso,
            ...(item.error ? { error: stripVTControlCharacters(String(item.error)).slice(0, 160) } : {}),
          });
        }
      }
      const mcpServers = keepalive ? [] : Array.from(this._mcpServerCache.values());

      const activeTurnsCount = this._occupiedTurnSlots;
      const drainingSessionIds = [...new Set([...this.externalDrainingSessions, ...(this._listExternallyLockedSessions?.() || [])].filter(Boolean))].slice(0, 200);
      const busy = activeTurnsCount > 0 || drainingSessionIds.length > 0;
      const diag = this.getActiveTurnDiagnostics();
      const occupiedTurns = [...this.activeSessionTurns.values()];
      const activeSessionIds = [...new Set([
        ...(Array.isArray(diag.sessionIds) ? diag.sessionIds : []),
        ...occupiedTurns.map((turn) => turn.sessionId),
        ...drainingSessionIds,
      ].filter(Boolean))].slice(0, 200);
      const activeTurnIds = [...new Set([
        ...occupiedTurns.map((turn) => turn.turnId),
        ...this._preparingTurns.keys(),
        ...this.activeTurns.keys(),
        ...Array.from(this.sessionQueues.values()).flat().map((env) => env && env.turnId).filter(Boolean),
      ].filter(Boolean))].slice(0, 200);
      let githubAuthPayload;
      if (!keepalive) {
        const profileMetadata = new Map(githubAuth.profiles.map((profile) => [profile.profileId, profile]));
        const probeProfiles = readiness?.probes?.githubApi?.profiles || {};
        const inconclusiveProfiles = new Set(Object.entries(probeProfiles)
          .filter(([id, probe]) => probe?.ok === false
            && !['github_auth_required', 'github_unauthorized'].includes(probe.reason) && !ghActiveProfiles?.[id])
          .map(([id]) => id));
        const timedOutProfiles = new Set(Object.entries(probeProfiles)
          .filter(([id, probe]) => probe?.reason === 'github_etimedout' && !ghActiveProfiles?.[id])
          .map(([id]) => id));
        const readinessCheckedAt = Number(readiness?.githubCheckedAt || 0);
        for (const [profileId, login] of Object.entries(ghActiveProfiles || {})) {
          if (profileId === 'default') continue;
          const previous = profileMetadata.get(profileId);
          if ((typeof previous?.refreshable === 'boolean' || previous?.recentEvents?.length)
            && Date.parse(previous.checkedAt) > readinessCheckedAt) continue;
          const { recentEvents, lastTransitionAt, lastFailureReason, consecutiveFailures,
            refreshSuccesses, refreshFailures, refreshReuses } = previous || {};
          const diagnostics = recentEvents?.length ? { recentEvents, lastTransitionAt, lastFailureReason,
            consecutiveFailures, refreshSuccesses, refreshFailures, refreshReuses } : {};
          if (login && (previous?.status !== 'authenticated' || previous.login !== login)) {
            profileMetadata.set(profileId, { profileId, login, host: 'github.com', status: 'authenticated', ...diagnostics });
          } else if (!login && previous?.status === 'authenticated' && !inconclusiveProfiles.has(profileId)
            && !(readinessCheckedAt > 0 && Date.parse(previous.checkedAt) > readinessCheckedAt)) {
            profileMetadata.set(profileId, { profileId, host: 'github.com', status: 'auth_required', ...diagnostics });
          }
        }
        githubAuthPayload = { ...githubAuth, cliAvailable: githubAuth.cliAvailable || Boolean(ghActiveProfiles),
          ...(timedOutProfiles.size ? { probeTimedOut: true } : {}), profiles: [...profileMetadata.values()] };
      }
      const payload = {
        azureAuth: this.azureAuth.getCached(),
        ...(githubAuthPayload ? { githubAuth: githubAuthPayload } : {}),
        displayName: this.displayName,
        adapterType: this.adapterType, protocol: resolveClientProtocolVersion(process.env),
        ...(this.adapterType === 'copilot-cli' && typeof this.runner?.getCopilotQuota === 'function'
          ? { copilotQuota: this.runner.getCopilotQuota() } : {}),
        ...(this.adapterType === 'copilot-cli' && typeof this.runner?.getCopilotAccounts === 'function'
          ? { copilotAccounts: this.runner.getCopilotAccounts() } : {}),
        status: busy ? 'busy' : 'online',
        busy,
        activeTurnsCount,
        // Session ordering alone does not signal host-wide congestion to Hub routing.
        queuedTurnsCount: this.maxConcurrentTurns === Infinity ? 0 : diag.queuedTurns,
        ...this.hostTelemetry.snapshot(),
        ...(this.runtimeMetrics ? { transportMetrics: this.runtimeMetrics.snapshot() } : {}),
        activeSessionIds,
        drainingSessionIds,
        ...(this.draining ? { draining: true } : {}),
        activeTurnIds,
        turnInventoryComplete: !this.draining && drainingSessionIds.length === 0
          && activeTurnIds.length < 200 && activeSessionIds.length < 200,
        turnActivity: diag.turns.map(({ turnId, lastActivityAt, awaitingApprovalCount }) => ({
          turnId, lastActivityAt, ...(awaitingApprovalCount > 0 ? { awaitingHuman: true } : {}),
        })),
        version: this.version,
        machine: this.machine,
        ...detectHostOsInfo(),
        startedAt: this.startedAt,
        ...(this.runner?.askAttemptEvidence === true ? { askRuntimeId: this.askRuntimeId } : {}),
        models: Array.isArray(modelsResult)
          ? modelsResult
          : (Array.isArray(modelsResult?.models) ? modelsResult.models : []),
        ...(modelsResult && !Array.isArray(modelsResult) && (modelsResult.modelsSource === 'live' || modelsResult.modelsSource === 'fallback')
          ? { modelsSource: modelsResult.modelsSource } : {}), ...(modelsResult && !Array.isArray(modelsResult) && typeof modelsResult.defaultModel === 'string' && modelsResult.defaultModel.trim() ? { defaultModel: modelsResult.defaultModel.trim().slice(0, 120) } : {}),
        workspaces: Object.keys(this.workspacesMap),
        ...(mcpServers.length > 0 ? { mcpServers } : {}),
        ...(Array.isArray(scheduledResult) && scheduledResult.length > 0 ? { scheduledTasks: scheduledResult } : {}),
        ...(updateStatus && typeof updateStatus === 'object' ? { updateStatus } : {}),
        ...(Number.isInteger(localSessionCountResult) && localSessionCountResult >= 0
          ? { localSessionCount: localSessionCountResult } : {}),
        ...this._buildHeartbeatFields({
          unifiedPremerge: true,
          unifiedPremergeContractVersion: UNIFIED_PREMERGE_CONTRACT_VERSION,
          adoReadonlyPrReview: true,
          adoPrLifecycleContractVersion: ADO_PR_LIFECYCLE_CONTRACT_VERSION,
          pendingTurnWakeup: true,
          hubMemoryRecall: true,
          ...(this.onPruneLocalSessions ? { sessionPrune: true } : {}),
        }),
        ...(controlPlane ? { controlPlane } : {}),
      };

      if (keepalive) {
        // Lightweight keepalive omits workspaceTree so the hub preserves its stored snapshot.
      } else if (treeResult === TIMEOUT || treeResult === DEFERRED || treeResult === null) {
        if (treeResult === TIMEOUT) {
          const waitMs = Math.min(this.heartbeatCollectTimeoutMs, this.workspaceTreeInitialWaitMs);
          this.logger.warn(`[web-agent-hub] getWorkspaceTree timed out after ${waitMs}ms; sending keepalive heartbeat`);
        }
        if (Array.isArray(this._lastWorkspaceTree)) {
          payload.workspaceTree = this._lastWorkspaceTree;
        }
      } else {
        const tree = Array.isArray(treeResult) ? treeResult : [];
        this._lastWorkspaceTree = gitAuthEvidence !== currentGitAuthEvidence ? tree.map(({ git, ...ws }) => ws) : tree;
        payload.workspaceTree = this._lastWorkspaceTree;
      }
      if (Array.isArray(payload.workspaceTree)) {
        payload.workspaceTree = payload.workspaceTree.map((ws) => {
          if (!ws.git) return ws;
          const git = { ...ws.git };
          const owner = /^([^/]+)\/[^/]+$/.exec(String(git.repo || ''))?.[1].toLowerCase();
          const profileId = owner && git.remoteHost === 'github.com'
            ? resolveGitHubProfileForRepo(git.repo, this.githubBindings, this.githubPromptOptions) || 'default' : '';
          if (profileId && profileId !== 'default') git.githubProfileId = profileId;
          if (profileId && ghActiveProfiles) {
            git.githubProfileReady = Object.hasOwn(ghActiveProfiles, profileId)
              && ghActiveProfiles[profileId]?.toLowerCase() === owner;
          }
          git.canCreatePr = Boolean(owner) && git.remoteHost === 'github.com' && git.githubProfileReady !== false
            && controlPlane?.canCreatePr === true && controlPlane.probes?.githubApi?.profiles?.[profileId]?.ok !== false
            && (Boolean(profileId && profileId !== 'default' && git.githubProfileReady)
              || controlPlane.ghPrOwners?.some((login) => login.toLowerCase() === owner) === true);
          applyGitHubHttpsReadiness(git, { profileId, probes: controlPlane?.probes,
            profileReady: git.githubProfileId ? git.githubProfileReady : undefined });
          if (git.pushTransport === 'ssh') {
            if (git.sshIdentityVerified !== true || treeResult === TIMEOUT || treeResult === DEFERRED || treeResult === null) {
              git.sshIdentityVerified = false;
              git.canGitPush = false;
              if (git.pushHealth === 'ok') {
                git.pushHealth = 'warning';
                git.pushHealthReason = 'ssh_identity_unverified';
              }
            }
            const reasons = (git.pushHealthReason || '').split('; ').filter((reason) => reason && reason !== 'ssh_push_only_no_gh_pr');
            if (['github.com', 'ssh.github.com'].includes(git.remoteHost) && git.canGitPush && !git.canCreatePr) {
              reasons.push('ssh_push_only_no_gh_pr');
            }
            if (reasons.length) git.pushHealthReason = reasons.join('; ').slice(-160);
            else delete git.pushHealthReason;
          }
          return { ...ws, git };
        });
      }

      this._pendingReportedActiveSessionIds = new Set(activeSessionIds);
      const res = await this._fetchWithTimeout(`${this.hubUrl}/api/hosts/heartbeat`, {
        method: 'POST',
        headers: this._authHeaders(),
        body: JSON.stringify(payload),
      }, this.heartbeatTimeoutMs);
      if (!res || res.ok === false) {
        const status = res && typeof res.status === 'number' ? res.status : 'unknown';
        let detail = '';
        if (res && typeof res.text === 'function') {
          try { detail = String(await res.text()).slice(0, 200); } catch {}
        }
        this._lastHeartbeatError = `HTTP ${status}${detail ? `: ${detail}` : ''}`;
        this.logger.warn(`[web-agent-hub] heartbeat rejected (${this._lastHeartbeatError})`);
        if (status === 408 || status === 429 || (typeof status === 'number' && status >= 500)) this._scheduleHeartbeatRetry();
      } else {
        this._clearHeartbeatRetry(); this._lastReportedActiveSessionIds = new Set(activeSessionIds);
        this._lastHeartbeatOkAt = Date.now();
        this._lastHeartbeatError = '';
        if (!this.draining && typeof res.json === 'function') {
          try {
            const hbData = await res.json();
            applyNegotiatedProtocol(this, hbData, process.env);
            if (hbData && Number(hbData.pendingTurnCount) > 0) this.pullPendingTurns().catch(() => {});
            if (hbData?.verificationBaseRetryPending === true) this._nudgeVerificationBaseRetry();
          } catch {}
        }
      }
    } catch (err) {
      this._lastHeartbeatError = err && err.message ? err.message : String(err);
      this.logger.warn('[web-agent-hub] heartbeat failed:', this._lastHeartbeatError);
      this._scheduleHeartbeatRetry();
    } finally {
      this._pendingReportedActiveSessionIds = null;
      this._heartbeatInFlight = false;
      if (this._githubHeartbeatPending) {
        this._githubHeartbeatPending = false; this._idleClearHeartbeatPending = false;
        if (!this.stopped) this.sendHeartbeat().catch(() => this.logger.warn('[web-agent-hub] GitHub heartbeat refresh failed.'));
      } else if (this._idleClearHeartbeatPending) {
        this._idleClearHeartbeatPending = false;
        if (!this.stopped && !this.draining) this.sendHeartbeat({ keepalive: true }).catch(() => {});
      }
    }
  },

  async _nudgeVerificationBaseRetry() {
    if (this.stopped || this.draining || this._verificationBaseRetryInFlight) return;
    this._verificationBaseRetryInFlight = true;
    try {
      const response = await this._fetchWithTimeout(`${this.hubUrl}/api/hosts/verification-base-retry`, {
        method: 'POST',
        headers: this._authHeaders(),
        body: '{}',
      }, 30_000);
      if (!response?.ok) this.logger.warn('[web-agent-hub] Verification base retry request deferred:', response?.status);
    } catch (error) {
      this.logger.warn('[web-agent-hub] Verification base retry request failed:', error.name);
    } finally {
      this._verificationBaseRetryInFlight = false;
    }
  },

  _fetchWithTimeout(url, options = {}, timeoutMs = this.httpTimeoutMs) {
    const effectiveTimeout = Number(timeoutMs);
    if (!Number.isFinite(effectiveTimeout) || effectiveTimeout <= 0) {
      return Promise.resolve().then(() => this.fetchImpl(url, options));
    }
    const controller = new AbortController();
    const externalSignal = options && options.signal ? options.signal : null;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else if (typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const err = new Error(`Request timed out after ${effectiveTimeout}ms`);
        err.name = 'TimeoutError';
        err.code = 'ETIMEDOUT';
        reject(err);
      }, effectiveTimeout);
      if (typeof timer.unref === 'function') timer.unref();
    });
    const fetchOpts = { ...options, signal: controller.signal };
    const fetchPromise = Promise.resolve().then(() => this.fetchImpl(url, fetchOpts));
    // Avoid unhandled rejection if fetchImpl rejects after timeout wins the race.
    fetchPromise.catch(() => {});
    return Promise.race([fetchPromise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    });
  },

  _publishHostGroup(type, sessionId, payload = {}) {
    if (!this.hostId) return false;
    return this._sendWs({
      type: 'sendToGroup',
      group: `host:${this.hostId}`,
      dataType: 'json',
      data: {
        v: '1.0',
        type,
        hostId: this.hostId,
        sessionId: sessionId ? String(sessionId) : '',
        payload: {
          bridgeId: this._bridgeInstanceId,
          ...payload,
        },
      },
    });
  },

  _hasSeenTurn(turnId) {
    const tid = String(turnId || '').trim();
    if (!tid) return false;
    if (this._seenTurnIds.has(tid) || this.activeTurns.has(tid)) return true;
    for (const q of this.sessionQueues.values()) {
      if (Array.isArray(q) && q.some((item) => item && item.turnId === tid)) return true;
    }
    return false;
  },

  _markTurnSeen(turnId) {
    const tid = String(turnId || '').trim();
    if (!tid) return;
    const now = Date.now();
    this._seenTurnIds.set(tid, now);
    if (this._seenTurnIds.size > 2000) {
      const cutoff = now - 30 * 60 * 1000;
      for (const [k, ts] of this._seenTurnIds.entries()) {
        if (ts < cutoff || this._seenTurnIds.size > 1500) {
          this._seenTurnIds.delete(k);
        } else {
          break;
        }
      }
    }
  },

  _ackPendingTurn(turnId) {
    const tid = String(turnId || '').trim();
    if (!tid || !this.hubUrl || !this.hostToken) return Promise.resolve(false);
    return Promise.resolve()
      .then(() => this._fetchWithTimeout(`${this.hubUrl}/api/hosts/pending-turns/${encodeURIComponent(tid)}/ack`, {
        method: 'POST',
        headers: this._authHeaders(),
        body: '{}',
      }, this.ackTimeoutMs))
      .then((res) => Boolean(res && res.ok !== false))
      .catch(() => false);
  },

  async pullPendingTurns() {
    if (this.stopped || this.draining || this._pullPendingInFlight) return 0;
    if (!this.hubUrl || !this.hostToken) return 0;
    this._pullPendingInFlight = true;
    let recovered = 0;
    try {
      const res = await this._fetchWithTimeout(`${this.hubUrl}/api/hosts/pending-turns`, {
        method: 'GET',
        headers: this._authHeaders(),
      }, this.heartbeatTimeoutMs);
      if (!res || res.ok === false || typeof res.json !== 'function') return 0;
      const data = await res.json();
      const items = Array.isArray(data && data.pendingTurns) ? data.pendingTurns : [];
      for (const item of items) {
        if (this.stopped || this.draining) break;
        const env = item && item.envelope && typeof item.envelope === 'object' ? item.envelope : null;
        if (!env || env.type !== 'turn.start' || !env.turnId) continue;
        if (this._hasSeenTurn(env.turnId)) {
          this._ackPendingTurn(env.turnId);
          continue;
        }
        const deferred = this._deferredDrainingSteers.get(env.turnId);
        const stillExternallyDraining = Boolean(
          env.sessionId && (this.externalDrainingSessions.has(env.sessionId) || this._isExternallyLocked(env.sessionId)),
        );
        if (deferred && stillExternallyDraining && (Date.now() - deferred.deferredAt) < DEFERRED_DRAINING_STEER_GRACE_MS) {
          continue;
        }
        recovered += 1;
        this.logger.info(`[web-agent-hub] recovering unacked turn ${env.turnId} (session=${env.sessionId || ''})`);
        this.handleEnvelope(env, { fromHub: true, fromPendingRecovery: true }).catch((err) => {
          this.logger.error('[web-agent-hub] recovered envelope error:', err);
        });
      }
      if (recovered > 0 && this.wsConnected && this._wsLiveness && (Date.now() - (this._wsOpenedAt || 0)) >= 5000) {
        this._wsLiveness.probeNow();
      }
      return recovered;
    } catch (err) {
      this.logger.warn('[web-agent-hub] pullPendingTurns failed:', err && err.message ? err.message : err);
      return recovered;
    } finally {
      this._pullPendingInFlight = false;
      if (this._pullPendingAgain && !this.stopped && !this.draining) {
        this._pullPendingAgain = false;
        this.pullPendingTurns().catch(() => {});
      }
    }
  },

  _startFallbackPoll() {
    if (this.stopped || this.draining || this.fallbackPollTimer) return;
    this.fallbackPollTimer = setInterval(() => {
      if (this.stopped || this.draining) {
        this._stopFallbackPoll();
        return;
      }
      if (!this.wsConnected || this.wsQuotaDegraded) {
        this.pullPendingTurns().catch(() => {});
      }
    }, this.fallbackPollIntervalMs);
    if (typeof this.fallbackPollTimer.unref === 'function') this.fallbackPollTimer.unref();
  },

  _stopFallbackPoll() {
    if (this.fallbackPollTimer) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
  },

  _markWsHealthy() {
    this.wsQuotaDegraded = false;
    this._wsFastCloseCount = 0;
    this._wsBackoffStep = 0;
    this._stopFallbackPoll();
  },

  async _connect() {
    if (this.stopped) return;
    const wsConnectStartMs = Date.now();
    try {
      const res = await this._fetchWithTimeout(`${this.hubUrl}/api/pubsub/negotiate`, {
        method: 'POST', headers: this._authHeaders(), body: JSON.stringify({}),
      }, this.heartbeatTimeoutMs);
      if (!res.ok) throw new Error(`Negotiate HTTP ${res.status}`);
      const data = await res.json();
      if (data.mode !== 'webpubsub' || !data.url) {
        this.logger.warn('[web-agent-hub] Web PubSub not configured on server; using HTTP fallback polling and retrying in 15s.');
        this._startFallbackPoll();
        this._scheduleReconnect(15000);
        return;
      }

      const ws = new this.WebSocketImpl(data.url, 'json.webpubsub.azure.v1');
      this.ws = ws;
      let wsOpenedAt = 0; let recordedFirstDown = false; let sawQuotaDisconnect = false; let joinAckId = null; let liveness = null;

      const clearWsLiveness = () => {
        if (liveness) liveness.clear();
        if (this.ws === ws) this._wsLiveness = null;
      };

      const forceReconnectWs = (reason) => {
        if (this.ws !== ws || this.stopped) return;
        if (reason) this.logger.warn(reason);
        clearWsLiveness();
        if (this._wsStableTimer) {
          clearTimeout(this._wsStableTimer);
          this._wsStableTimer = null;
        }
        // Detach the half-open socket immediately so fallback polling and reconnect
        // do not wait for OS TCP timeouts on ws.close().
        this.ws = null;
        this.wsConnected = false;
        this._startFallbackPoll();
        if (!this.draining) this.pullPendingTurns().catch(() => {});
        try { ws.close(); } catch {}
        this._scheduleReconnect(1000);
      };

      liveness = createWsLivenessController({ bridge: this, ws, onForceReconnect: forceReconnectWs });

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        const hadOpenedBefore = Boolean(this._wsOpenedAt);
        wsOpenedAt = Date.now();
        this._wsOpenedAt = wsOpenedAt;
        this._wsLastMessageAt = wsOpenedAt;
        this.wsConnected = true;
        this.runtimeMetrics?.recordWsOpen(wsOpenedAt - wsConnectStartMs, { reconnect: hadOpenedBefore });
        if (!this.wsQuotaDegraded) {
          this.logger.info(`[web-agent-hub] connected to Web PubSub as host:${this.hostId}`);
        }
        joinAckId = this.ackSeq++;
        this._sendWs({
          type: 'joinGroup',
          group: `host:${this.hostId}`,
          ackId: joinAckId,
        });
        const activeSessions = new Set([...this.activeSessionTurns.values()].map((t) => t.sessionId).filter(Boolean));
        for (const sid of activeSessions) this._publishActiveTurnStates(sid);
        if (!this.draining) {
          this.pullPendingTurns().catch(() => {});
          if (!this._lastHeartbeatOkAt || Date.now() - this._lastHeartbeatOkAt >= 5000) {
            this.sendHeartbeat({ keepalive: true }).catch(() => {});
          }
        }
        if (this._wsStableTimer) clearTimeout(this._wsStableTimer);
        this._wsStableTimer = setTimeout(() => {
          this._wsStableTimer = null;
          if (this.ws === ws && this.wsConnected && !sawQuotaDisconnect) {
            if (this.wsQuotaDegraded || this._wsFastCloseCount > 0) {
              this.logger.info(`[web-agent-hub] Web PubSub realtime connection stabilized for host:${this.hostId}; exiting HTTP fallback polling.`);
            }
            this._markWsHealthy();
          }
        }, Math.min(this.fastCloseThresholdMs, 5000));
        if (typeof this._wsStableTimer.unref === 'function') this._wsStableTimer.unref();

        this._wsLiveness = liveness;
        liveness.start();
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        const nowMsgMs = Date.now();
        this._wsLastMessageAt = nowMsgMs;
        if (!recordedFirstDown && wsOpenedAt > 0) { recordedFirstDown = true; this.runtimeMetrics?.recordFirstDown(nowMsgMs - wsOpenedAt); }
        let frame;
        try { frame = JSON.parse(event.data); } catch { return; }
        if (frame.type === 'system' && frame.event === 'disconnected') {
          const reason = String(frame.message || '').trim();
          if (/message count|quota|limit/i.test(reason)) {
            sawQuotaDisconnect = true;
            this.wsQuotaDegraded = true;
          }
          if (reason) {
            this.logger.warn(`[web-agent-hub] Web PubSub disconnected: ${reason}`);
          }
          return;
        }
        if (frame.type === 'ack' && liveness.onAck(frame.ackId)) {
          return;
        }
        if (frame.type === 'ack' && joinAckId !== null && frame.ackId === joinAckId && frame.success !== false) {
          joinAckId = null;
          if (this.wsQuotaDegraded || this._wsFastCloseCount > 0) {
            this.logger.info(`[web-agent-hub] Web PubSub realtime connection recovered for host:${this.hostId}; exiting HTTP fallback polling.`);
          }
          this._markWsHealthy();
          this._probeExternalDrainingSessions({ force: true });
          return;
        }
        return this._handlePubSubMessage(frame).catch((err) => {
          this.logger.error('[web-agent-hub] envelope error:', err);
        });
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        clearWsLiveness();
        if (this._wsStableTimer) {
          clearTimeout(this._wsStableTimer);
          this._wsStableTimer = null;
        }
        this.ws = null;
        this.wsConnected = false;
        if (this.stopped) return;
        this._startFallbackPoll();
        const livedMs = wsOpenedAt > 0 ? Math.max(0, Date.now() - wsOpenedAt) : 0;
        let delayMs = 3000;
        if (sawQuotaDisconnect || this.wsQuotaDegraded) {
          this.wsQuotaDegraded = true;
          const idx = Math.min(this._wsBackoffStep, this.quotaReconnectDelaysMs.length - 1);
          delayMs = this.quotaReconnectDelaysMs[idx];
          this._wsBackoffStep += 1;
          this.logger.warn(
            `[web-agent-hub] Web PubSub quota limit active; using HTTP fallback polling (retrying WS in ${Math.round(delayMs / 1000)}s)...`,
          );
        } else if (wsOpenedAt > 0 && livedMs < this.fastCloseThresholdMs) {
          this._wsFastCloseCount += 1;
          if (this._wsFastCloseCount >= 2) {
            const idx = Math.min(this._wsBackoffStep, this.fastCloseReconnectDelaysMs.length - 1);
            delayMs = this.fastCloseReconnectDelaysMs[idx];
            this._wsBackoffStep += 1;
            this.logger.warn(
              `[web-agent-hub] WebSocket closed rapidly (${this._wsFastCloseCount}x); using HTTP fallback polling (reconnecting in ${Math.round(delayMs / 1000)}s)...`,
            );
          } else {
            this.logger.warn('[web-agent-hub] WebSocket closed; reconnecting in 3s...');
          }
        } else {
          this._wsFastCloseCount = 0;
          this._wsBackoffStep = 0;
          this.logger.warn('[web-agent-hub] WebSocket closed; reconnecting in 3s...');
        }
        this._scheduleReconnect(delayMs);
      });

      ws.addEventListener('error', (err) => {
        if (this.ws !== ws) return;
        this.logger.warn('[web-agent-hub] WebSocket error:', err && err.message ? err.message : err);
      });
    } catch (err) {
      this.logger.warn('[web-agent-hub] connect failed:', err && err.message ? err.message : err);
      this._startFallbackPoll();
      this._scheduleReconnect(5000);
    }
  },

  _scheduleReconnect(delayMs) {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect().catch(() => {});
    }, delayMs);
  },

  _sendWs(payload) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  },

  publishToSession(sessionId, type, turnId, payload) {
    const activity = this._preparingTurns.get(turnId) || this.activeTurns.get(turnId)?.activityState;
    if (activity?.muteFollowupEvents && type.startsWith('turn.')) return false;
    return this._sendWs({
      type: 'sendToGroup',
      group: `session:${sessionId}`,
      dataType: 'json',
      data: {
        v: '1.0',
        type,
        sessionId,
        turnId,
        hostId: this.hostId,
        ts: new Date().toISOString(),
        payload: payload || {},
      },
    });
  },

  async _readJournalBytes(nativeSid, hubSid) {
    try { const n = typeof this.getSessionJournalBytes === 'function' ? await Promise.resolve(this.getSessionJournalBytes(String(nativeSid || ''), String(hubSid || ''))) : null; return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null; } catch { return null; }
  },
  async _syncSession({ sessionId, payload }) {
    const dshSessionId = String(payload?.dshSessionId || '');
    if (!sessionId || (this.draining && !this._hasSessionWork(sessionId))) return;
    if (!this.draining && dshSessionId && this.onSessionBound) this.onSessionBound(dshSessionId, String(sessionId));
    // Replay live state before disk IO. A draining bridge must not announce idle or rebind a watcher.
    if (!this._publishActiveTurnStates(sessionId) && !this.draining && !this.externalDrainingSessions.has(sessionId) && !this._isExternallyLocked(sessionId)) this.publishToSession(sessionId, 'turn.state', '', { active: false });
    if (payload?.liveOnly === true && !this._isRelaySession(sessionId, payload)) return;
    if (await this._syncRelaySession(sessionId, payload) || !this.readSessionHistory) return;
    const cacheKey = `${sessionId}\0${dshSessionId}`;
    let readPromise = this._syncHistoryInFlight?.get(cacheKey);
    if (!readPromise) {
      readPromise = Promise.resolve().then(() => this.readSessionHistory(dshSessionId, String(sessionId)))
        .finally(() => { if (this._syncHistoryInFlight?.get(cacheKey) === readPromise) this._syncHistoryInFlight.delete(cacheKey); });
      this._syncHistoryInFlight?.set(cacheKey, readPromise);
    }
    const [messages, journalBytes] = await Promise.all([readPromise, this._readJournalBytes(dshSessionId, sessionId)]);
    if (this.stopped || !Array.isArray(messages) || (!messages.length && !dshSessionId && journalBytes === null) || (this.draining && !this._hasSessionWork(sessionId))) return;
    const history = messages.slice(-60);
    const historyRevision = createHash('sha256').update(JSON.stringify(journalBytes !== null ? [dshSessionId, history, journalBytes] : [dshSessionId, history])).digest('hex');
    if (historyRevision !== payload?.knownHistoryRevision) this.publishToSession(sessionId, 'session.history', '', { dshSessionId, messages: history, historyRevision, ...(journalBytes !== null ? { journalBytes } : {}) });
  },

  async _handlePubSubMessage(frame) {
    if (frame.type !== 'message' || !frame.data) return;
    // Azure marks management sends to a user as server messages; clients can only publish to groups.
    await this.handleEnvelope(frame.data, { fromHub: frame.from === 'server', serverFrame: frame.from === 'server' && frame.dataType === 'json' });
  },

  async _hubApiRequest(method, apiPath, body = null, { timeoutMs = this.httpTimeoutMs, signal } = {}) {
    const effectiveTimeout = Number(timeoutMs);
    const controller = Number.isFinite(effectiveTimeout) && effectiveTimeout > 0 ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), effectiveTimeout) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    let responseStatus = 0;
    try {
      const requestSignal = controller && signal ? AbortSignal.any([controller.signal, signal]) : (controller?.signal || signal);
      requestSignal?.throwIfAborted();
      const opts = {
        method,
        headers: this._authHeaders(),
        ...(requestSignal ? { signal: requestSignal } : {}),
      };
      if (body !== null && method !== 'GET' && method !== 'HEAD') {
        opts.body = JSON.stringify(body);
      }
      const res = await this.fetchImpl(`${this.hubUrl}${apiPath}`, opts);
      const httpStatus = responseStatus = res && typeof res.status === 'number' ? res.status : 0;
      let data = {};
      if (res && typeof res.json === 'function') {
        try { data = await res.json(); } catch (err) {
          if (controller) throw err;
        }
      }
      return {
        ok: Boolean(res && res.ok),
        httpStatus,
        data,
        ...(data && data.code ? { code: data.code } : {}),
        ...(data && data.error ? { error: data.error } : (!res || !res.ok ? { error: `HTTP ${httpStatus}` } : {})),
      };
    } catch (err) {
      return {
        ok: false,
        httpStatus: 0,
        data: {},
        responseStatus,
        timedOut: controller?.signal.aborted === true,
        error: err && err.message ? err.message : String(err),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },

  async _readPersistedReplyProvenance(response, turnId, isRoom) {
    if (isRoom || typeof response?.json !== 'function' || response.status === 204) return {};
    try {
      const { message } = await response.json();
      if (message?.turnId !== turnId || message.role !== 'assistant' || message.hidden === true) return {};
      return {
        ...(message.reasoningMeta ? { reasoningMeta: sanitizeBroadcastTurnTelemetry(message.reasoningMeta) } : {}),
        ...(message.requestedModel ? { replyRequestedModel: message.requestedModel } : {}),
      };
    } catch (error) {
      this.logger.warn?.('[web-agent-hub] Could not read saved reply metadata; history will reconcile:', error?.message);
      return {};
    }
  },

  async _persistMessageWithRetry(sessionId, bodyObj, { maxAttempts = 3, baseDelayMs = 400, timeoutMs = this.httpTimeoutMs, maxRetryDelayMs = Infinity } = {}) {
    if (this._isRelaySession(sessionId, bodyObj)) return null;
    const url = `${this.hubUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`;
    const jb = bodyObj && typeof bodyObj === 'object' && bodyObj.journalBytes === undefined ? await this._readJournalBytes(bodyObj.externalSessionId || '', sessionId) : null;
    const serialized = JSON.stringify(jb !== null ? { ...bodyObj, journalBytes: jb } : bodyObj);
    let delayMs = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const backoffMs = Math.max(0, baseDelayMs) * 2 ** (attempt - 1);
      let res;
      try {
        res = await this._fetchWithTimeout(url, {
          method: 'POST',
          headers: this._authHeaders(),
          body: serialized,
        }, timeoutMs);
      } catch (err) {
        if (attempt >= maxAttempts || backoffMs > maxRetryDelayMs) throw err;
        delayMs = backoffMs;
        continue;
      }
      // Support minimal fetch mocks while checking real HTTP responses outside the network error handler.
      if (res?.ok !== false) return res;
      const status = Number(res.status) || 0;
      const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
      const retryAfterMs = status === 503 || status === 429 ? messageRetryAfterMs(res.headers) : 0;
      delayMs = Math.max(backoffMs, retryAfterMs);
      let detail = '';
      try {
        if (typeof res.text === 'function') detail = String(await res.text()).slice(0, 200);
      } catch {
        // Preserve the known HTTP status if the error body cannot be read.
      }
      // Best-effort flushes and wait notices stop rather than retry before the server allows it.
      if (!retryable || attempt >= maxAttempts || delayMs > maxRetryDelayMs) {
        throw new Error(`云端落库消息失败 (HTTP ${status}${detail ? `: ${detail}` : ''})`);
      }
    }
    throw new Error('云端落库消息失败');
  },
};

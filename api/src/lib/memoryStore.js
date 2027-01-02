'use strict';

const { sanitizeAgentLabels } = require('./agentOperations');
const { closedHumanBoundaryPatch } = require('./humanBoundaryGate');
const crypto = require('node:crypto');
const { PROJECT_COORDINATOR_ROLE, sanitizeId } = require('./protocol');
const { validateProjectId } = require('./projects');
const { projectPartition, sortProjects, validateWrite, assertUnchanged } = require('./projectStorage');
const { sanitizeAzureConfig } = require('./azureAuth');
const azureOperations = require('./azureOperations');
const { sanitizeGithubConfig } = require('./githubAuth');
const githubOperations = require('./githubOperations');
const copilotAuthOperations = require('./copilotAuthOperations');
const issueLinks = require('./workOrderIssueLinks');
const { normalizeHostCapacity, mergeStoredHostTelemetry, fleetHeartbeatEvidence } = require('./hostCapacity');
const { nextCopilotAuth } = require('./hostCopilotAuth');
const { nextTurnInventory } = require('./turnLiveness');
const anomalyInbox = require('./anomalyInbox');
const { compareMessages, queuedMessageCreatedAt, queuedMessageFields } = require('./messageTableIndex');
const { toolTelemetryProjection } = require('./toolTelemetry');
const { attachmentSegment } = require('./attachmentScope');
const { queuedClaimHostIds, claimFence } = require('./workOrderClaim');
const {
  hasPendingLeaseFence, pendingTurnDigest, precedesRunnerEpoch, canReclaimUnsentTurn,
  invalidateWakeCheckpoint, pendingLeaseCompare, omitLegacyHostLimits, readHostCordon, nextHostCordon, updateHostLag, superMasterMemoryPartition,
  MAX_ATTACHMENT_BYTES, messagePage, contextPressurePatch, messageResetMeta, sanitizeRecoveryMeta, messageExecutionMeta,
  sanitizeRelativePath, validateAttachmentMetadata, validateAttachmentBuffer, hashKey,
  SUPER_MASTER_RUN_CAS_ATTEMPTS, nextAskRuntimeFence, materializeAskReplies, sourceScopeCanAdvance,
  fitHostRecordToBudget, sanitizeHiddenWorkspaces, normalizeReplyToMeta, normalizeCompactMeta,
  rolloverSuperMasterSession, buildStoredHandover, INTERNAL_SUPER_MASTER_ROLES,
  watchBatchProperties, planRoomBatchSweepClaim, currentExecutor, sweepMemoryPage, observeCommittedOperations,
} = require('./storeShared');
const { sanitizeAdapterType, messageRichFields, sessionCloudFields, agentNodeCloudFields, hostUpsertCloudFields, assertSessionAllowsCloudMessage } = require('./cloudAgentSanitizers');

class MemoryStore {
  #messageToolTelemetry = new WeakMap();
  #jsonSlots = new Map();
  #saveJsonSlot(key, expectedEtag, value) {
    if (this.#jsonSlots.get(key)?.etag !== expectedEtag) return false;
    this.#jsonSlots.set(key, { etag: (expectedEtag || 0) + 1, value: structuredClone(value) });
    return true;
  }
  async getBrandingSettings() { return structuredClone(this.#jsonSlots.get('branding') || null); }
  async saveBrandingSettings(expectedEtag, value) { return this.#saveJsonSlot('branding', expectedEtag, value); }
  async getDeviceRegistry() { return structuredClone(this.#jsonSlots.get('devices')) || { etag: undefined, value: { devices: {} } }; }
  async saveDeviceRegistry(expectedEtag, value) { return this.#saveJsonSlot('devices', expectedEtag, value); }
  async getHumanDecisions() { return structuredClone(this.#jsonSlots.get('humanDecisions')) || { etag: undefined, value: { items: {} } }; }
  async saveHumanDecisions(expectedEtag, value) { return this.#saveJsonSlot('humanDecisions', expectedEtag, value); }
  async getCapabilityVault() { return structuredClone(this.#jsonSlots.get('capabilityVault')) || { etag: undefined, value: { keys: {} } }; }
  async saveCapabilityVault(expectedEtag, value) { return this.#saveJsonSlot('capabilityVault', expectedEtag, value) ? (this._capabilityVaultVersion = (this._capabilityVaultVersion || 0) + 1, true) : false; }
  async getCapabilityUsage(dateKey) { return structuredClone(this.#jsonSlots.get(`capUsage:${dateKey}`)) || { etag: undefined, value: { dateUtc: dateKey, buckets: {} } }; }
  async saveCapabilityUsage(dateKey, expectedEtag, value) { return this.#saveJsonSlot(`capUsage:${dateKey}`, expectedEtag, value) ? (this._capabilityUsageVersion = (this._capabilityUsageVersion || 0) + 1, true) : false; }

  async getWatchBatchSet(sessionId) { return structuredClone(this.watchBatchSets?.get(sessionId) || { batches: [], etag: undefined }); }

  async saveWatchBatchSet(sessionId, batches, expectedEtag) {
    watchBatchProperties(batches);
    this.watchBatchSets ||= new Map();
    if (this.watchBatchSets.get(sessionId)?.etag !== expectedEtag) return false;
    this.watchBatchSets.set(sessionId, { batches: structuredClone(batches), etag: (expectedEtag || 0) + 1 });
    return true;
  }

  async listActiveWatchBatchSessions({ afterId = '', limit = 3 } = {}) {
    return [...(this.watchBatchSets || [])]
      .filter(([id, set]) => id > afterId && set.batches.some((batch) => batch.status === 'active'))
      .map(([id]) => id).sort().slice(0, limit);
  }

  async getPostMergeDeployBatch() { return structuredClone(this.postMergeDeployBatch || null); }

  async savePostMergeDeployBatch(expectedEtag, value) {
    if (this.postMergeDeployBatch?.etag !== expectedEtag) return false;
    this.postMergeDeployBatch = { etag: (expectedEtag || 0) + 1, value: structuredClone(value) };
    return true;
  }

  async getProtocolProbe(hostId) { return structuredClone(this.protocolProbes.get(hostId) || null); }

  async saveProtocolProbe(hostId, expectedEtag, value) {
    const previous = this.protocolProbes.get(hostId);
    if (previous?.etag !== expectedEtag) return false;
    this.protocolProbes.set(hostId, { etag: (expectedEtag || 0) + 1, value: structuredClone(value) });
    return true;
  }

  async claimRoomBatchSweep(nowMs, leaseUntil, { baseRetryOnly = false } = {}) {
    const claim = planRoomBatchSweepClaim(this.roomBatchSweepCursor ?? null, nowMs, {
      notBefore: this.roomBatchSweepNotBefore, retryReady: this.roomBatchRetryReady,
      nextScanAt: this.roomBatchNextScanAt, baseRetryOnly,
    });
    if (!claim) return false;
    this.roomBatchSweepNotBefore = leaseUntil;
    this.roomBatchRetryReady = false;
    this.roomBatchNextScanAt = claim.nextScanAt;
    return structuredClone(claim);
  }

  async finishRoomBatchSweep(leaseUntil, nextAt, cursor = null) {
    if (this.roomBatchSweepNotBefore !== leaseUntil) return false;
    this.roomBatchSweepNotBefore = nextAt;
    this.roomBatchRetryReady = Boolean(cursor?.baseRetries?.length);
    this.roomBatchNextScanAt = undefined;
    this.roomBatchSweepCursor = structuredClone(cursor);
    return true;
  }

  async claimQueueOutboxCleanup(nowMs, leaseUntil) {
    const notBefore = Number(this.queueOutboxCleanupNotBefore || 0);
    if (notBefore > nowMs) return { claimed: false, notBefore };
    this.queueOutboxCleanupNotBefore = leaseUntil;
    return { claimed: true, notBefore: leaseUntil };
  }

  async finishQueueOutboxCleanup(leaseUntil, nextAt) {
    if (this.queueOutboxCleanupNotBefore !== leaseUntil) return false;
    this.queueOutboxCleanupNotBefore = nextAt;
    return true;
  }

  _saveMemberDoc(map, memberId, revision, doc) {
    if ((map.get(memberId)?.revision ?? 0) !== revision) return false;
    map.set(memberId, structuredClone({ revision: revision + 1, ...doc }));
    return true;
  }
  async getSessionFavorites(memberId) { return structuredClone(this.sessionFavorites.get(memberId) ?? { revision: 0, refs: [] }); }
  async saveSessionFavorites(memberId, revision, refs) { return this._saveMemberDoc(this.sessionFavorites, memberId, revision, { refs }); }
  async getChatPreferenceDefaults(memberId) { return structuredClone(this.chatPreferenceDefaults?.get(memberId) ?? { revision: 0, entries: {} }); }
  async saveChatPreferenceDefaults(memberId, revision, entries) { return this._saveMemberDoc(this.chatPreferenceDefaults ||= new Map(), memberId, revision, { entries }); }

  async recordAnomaly(input, now = Date.now()) {
    this.anomalies ||= new Map();
    const record = anomalyInbox.normalizeAnomaly(input, now);
    const old = this.anomalies.get(record.anomalyId);
    if (old && record.category === anomalyInbox.ISSUE_PATROL_CATEGORY) return structuredClone(old);
    if (old) { record.occurrences += old.occurrences; record.firstSeenAt = old.firstSeenAt; }
    this.anomalies.set(record.anomalyId, record);
    const sorted = [...this.anomalies.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    for (const r of sorted) {
      if (Date.parse(r.lastSeenAt) < now - anomalyInbox.TTL_MS || sorted.indexOf(r) >= anomalyInbox.MAX_RECORDS) this.anomalies.delete(r.anomalyId);
    }
    return structuredClone(record);
  }

  async listAnomalies() {
    return structuredClone([...(this.anomalies || new Map()).values()]
      .filter((r) => Date.parse(r.lastSeenAt) >= Date.now() - anomalyInbox.TTL_MS));
  }

  async enablePatrolPreset(memberId, task) {
    this.patrolPresets ||= new Map();
    const key = `${memberId}:${task.taskId}`;
    if (!this.patrolPresets.has(key)) this.patrolPresets.set(key, structuredClone(task));
    return structuredClone(this.patrolPresets.get(key));
  }

  async listPatrolPresets(memberId) {
    return structuredClone([...(this.patrolPresets || new Map())]
      .filter(([key]) => key.startsWith(`${memberId}:`)).map(([, task]) => task));
  }
  constructor() {
    this.hosts = new Map();
    this.protocolProbes = new Map();
    this.sessions = new Map();
    this.sessionFavorites = new Map();
    this.messages = new Map();
    this.blobs = new Map();
    this.invites = new Map();
    this.hostPairings = new Map();
    this.challenges = new Map();
    this.qrLogins = new Map();
    this.passkeys = new Map();
    this.agentNodes = new Map();
    this.shares = new Map();
    this.workOrders = new Map();
    this._workOrderVersions = new Map();
    this._wakeCheckpointGuards = new Map();
    this.workOrderIssueLinks = new Map();
    this.workOrderDispatches = new Map();
    this.bulkResolveRequests = new Map();
    this.superMasterRuns = new Map();
    this.superMasterAskScopes = new Map();
    this.superMasterPolicies = new Map();
    this.superMasterMemory = new Map();
    this.hubMemoryProposals = new Map();
    this.hubMemoryProposalReceipts = new Map();
    this.hubMemoryGuards = new Map();
    this.hubMemoryTurns = new Map();
    this.projects = new Map();
    this.azureConfigs = new Map();
    this.azureOperations = new Map();
    this.githubConfigs = new Map();
    this.githubOperations = new Map();
    this.copilotAuthOperations = new Map();
    this.githubStatus = new Map();
    this.pendingTurns = new Map();
    this.queueOutboxes = new Map();
    this.games = new Map();
    this._ledgerRevision = 0;
  }

  getLedgerRevision() {
    return this._ledgerRevision;
  }

  _bumpLedgerRevision() {
    this._ledgerRevision += 1;
  }

  async upsertHost(host, { onCommitted, isUpdateAvailable, authOnly = false, authObservedAtMs = Date.now() } = {}) {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const existing = this.hosts.get(host.hostId) || {};
    const { adapterType, memoryPatch } = hostUpsertCloudFields(host, existing);
    const auth = adapterType === 'copilot-cli' ? nextCopilotAuth(existing, host.copilotAuthStatus, authObservedAtMs) : null;
    if (authOnly) {
      if (!auth || !existing.hostId) return null;
      const record = { ...existing, ...auth };
      this.hosts.set(host.hostId, record);
      return record;
    }
    const askRuntimeFenceAt = nextAskRuntimeFence(host, existing, nowMs);
    if (askRuntimeFenceAt === null) return null;
    const { cordoned, cordonedAt, cordonedReason, ...merged } = {
      ...existing, ...host, ...memoryPatch,
      copilotAuthStatus: adapterType === 'copilot-cli' ? existing.copilotAuthStatus : undefined,
      copilotAuthObservedAt: adapterType === 'copilot-cli' ? existing.copilotAuthObservedAt : undefined,
      copilotAuthFailedAt: adapterType === 'copilot-cli' ? existing.copilotAuthFailedAt : undefined,
      ...auth,
      ...normalizeHostCapacity(host),
      ...fleetHeartbeatEvidence(host, existing),
      ...mergeStoredHostTelemetry(existing, host, nowMs),
      activeSessionIds: host.activeSessionIds ?? null, activeTurnIds: host.activeTurnIds ?? null,
      turnInventoryComplete: typeof host.turnInventoryComplete === 'boolean' ? host.turnInventoryComplete : null,
      turnInventory: nextTurnInventory(host, existing, nowMs),
      turnActivity: host.turnActivity ?? null,
      ...(askRuntimeFenceAt ? { askRuntimeFenceAt } : {}),
      workspaceTree: Array.isArray(host.workspaceTree)
        ? host.workspaceTree
        : (Array.isArray(existing.workspaceTree) ? existing.workspaceTree : []),
      mcpServers: Array.isArray(host.mcpServers)
        ? host.mcpServers
        : (Array.isArray(existing.mcpServers) ? existing.mcpServers : []),
      scheduledTasks: Array.isArray(host.scheduledTasks)
        ? host.scheduledTasks
        : (Array.isArray(existing.scheduledTasks) ? existing.scheduledTasks : []),
      updatedAt: now,
      lastSeenAt: now,
    };
    updateHostLag(merged, existing, isUpdateAvailable);
    const record = { ...fitHostRecordToBudget(omitLegacyHostLimits(merged)), ...readHostCordon(existing) };
    this.hosts.set(host.hostId, record);
    onCommitted?.(existing.hostId ? existing : null);
    return record;
  }

  async getHost(hostId) {
    return this.hosts.get(sanitizeId(hostId)) || null;
  }

  async setHostCordon(hostId, cordoned, reason, { nowMs = Date.now(), onCommitted } = {}) {
    const id = sanitizeId(hostId);
    const host = this.hosts.get(id);
    if (!host) return null;
    const state = nextHostCordon(host, cordoned, reason, nowMs);
    this.hosts.set(id, { ...host, ...state });
    if ((host.cordoned === true) !== state.cordoned) onCommitted?.(host.cordoned === true);
    return state;
  }

  async listHosts() {
    return Array.from(this.hosts.values());
  }

  async deleteHost(hostId) {
    return this.hosts.delete(sanitizeId(hostId));
  }

  async putQueueOutbox(sessionId, outboxId, payload) {
    const key = `${sanitizeId(sessionId)}:${sanitizeId(outboxId)}`;
    if (!this.queueOutboxes.has(key)) {
      this.queueOutboxes.set(key, structuredClone({ ...payload, sessionId, outboxId }));
    }
    return structuredClone(this.queueOutboxes.get(key));
  }

  async getQueueOutbox(sessionId, outboxId) {
    return structuredClone(this.queueOutboxes.get(`${sanitizeId(sessionId)}:${sanitizeId(outboxId)}`) || null);
  }

  async listQueueOutboxes(sessionId) {
    return [...this.queueOutboxes.values()].filter((r) => r.sessionId === sessionId)
      .map(({ outboxId, createdAt }) => ({ outboxId, createdAt }));
  }

  async listAllQueueOutboxes({ limit = 500 } = {}) {
    const out = [];
    const max = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 500)));
    for (const r of this.queueOutboxes.values()) {
      out.push({ sessionId: r.sessionId, outboxId: r.outboxId, createdAt: r.createdAt });
      if (out.length >= max) break;
    }
    return out;
  }

  async deleteQueueOutbox(sessionId, outboxId) {
    this.queueOutboxes.delete(`${sanitizeId(sessionId)}:${sanitizeId(outboxId)}`);
  }

  async cleanupQueueOutboxBlobs() {}

  async enqueuePendingTurn(hostId, turnId, envelope, {
    ttlMs = 15 * 60 * 1000, dispatchLeaseUntil = 0, dispatchLeaseSeq = 0, dispatchLeaseToken = '', reportAcknowledged = false,
  } = {}) {
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId || (envelope && envelope.turnId));
    if (!safeHostId || !safeTurnId || !envelope || typeof envelope !== 'object') return null;
    envelope = await require('./authRouting').prepareHostEnvelope(this, safeHostId, envelope);
    const now = Date.now();
    const boundedTtl = Math.max(30 * 1000, Math.min(7 * 86400000, Number(ttlMs) || 15 * 60 * 1000));
    const fenced = Number(dispatchLeaseUntil) > 0 || Number(dispatchLeaseSeq) > 0;
    const record = {
      hostId: safeHostId,
      turnId: safeTurnId,
      sessionId: sanitizeId(envelope.sessionId || ''),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + boundedTtl).toISOString(),
      ...(Number(dispatchLeaseUntil) > 0 ? { dispatchLeaseUntil: Number(dispatchLeaseUntil) } : {}),
      ...(Number(dispatchLeaseSeq) > 0 ? { dispatchLeaseSeq: Number(dispatchLeaseSeq) } : {}),
      ...(dispatchLeaseToken ? { dispatchLeaseToken: String(dispatchLeaseToken) } : {}),
      envelope,
    };
    let bucket = this.pendingTurns.get(safeHostId);
    if (!bucket) {
      bucket = new Map();
      this.pendingTurns.set(safeHostId, bucket);
    }
    if (fenced) {
      const fence = {
        dispatchLeaseUntil: Number(dispatchLeaseUntil) || 0,
        dispatchLeaseSeq: Number(dispatchLeaseSeq) || 0,
        dispatchLeaseToken: String(dispatchLeaseToken || ''),
      };
      if (fence.dispatchLeaseUntil > 0 && now >= fence.dispatchLeaseUntil) return null;
      const current = bucket.get(safeTurnId);
      if (current) {
        const cmp = pendingLeaseCompare(current, fence);
        if (current.ackedAt && !canReclaimUnsentTurn(current, fence)) {
          return reportAcknowledged && cmp === 0 && !current.retiredUnsent ? { acknowledged: true } : null;
        }
        if (cmp > 0) return null;
        if (cmp === 0 && Date.parse(current.expiresAt) > now) return structuredClone(current);
      }
    }
    bucket.set(safeTurnId, record);
    return { ...record };
  }

  async listPendingTurns(hostId, { limit = 20, now = Date.now(), sessionId = '', metadataOnly = false, deadlineMs = Infinity } = {}) {
    const safeHostId = sanitizeId(hostId);
    if (!safeHostId) return [];
    const bucket = this.pendingTurns.get(safeHostId);
    if (!bucket || bucket.size === 0) return [];
    const out = [];
    for (const [tid, rec] of bucket.entries()) {
      if (Date.now() >= deadlineMs) break;
      const exp = Date.parse(rec.expiresAt || '');
      if (Number.isFinite(exp) && exp <= now) {
        if (!metadataOnly) bucket.delete(tid);
        continue;
      }
      if (rec.ackedAt) continue;
      if (!sessionId || rec.sessionId === sessionId) {
        out.push(metadataOnly ? { turnId: tid, createdAt: rec.createdAt } : { ...rec });
      }
    }
    out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const cap = Math.max(1, Math.min(50, Number(limit) || 20));
    return out.slice(0, cap);
  }

  async getPendingTurn(hostId, turnId) {
    const bucket = this.pendingTurns.get(sanitizeId(hostId));
    const record = bucket && bucket.get(sanitizeId(turnId));
    return record && !record.ackedAt && Date.parse(record.expiresAt) > Date.now() ? structuredClone(record) : null;
  }

  async ackPendingTurn(hostId, turnId, { expectedDigest, retireUnsent = false } = {}) {
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId);
    if (!safeHostId || !safeTurnId) return false;
    const bucket = this.pendingTurns.get(safeHostId);
    if (!bucket) return false;
    const existing = bucket.get(safeTurnId);
    if (!existing || existing.ackedAt || (expectedDigest && pendingTurnDigest(existing) !== expectedDigest)) return false;
    if (hasPendingLeaseFence(existing)) {
      bucket.set(safeTurnId, {
        hostId: safeHostId,
        turnId: safeTurnId,
        sessionId: '',
        createdAt: existing.createdAt,
        expiresAt: existing.expiresAt,
        ...(Number(existing.dispatchLeaseUntil || 0) > 0 ? { dispatchLeaseUntil: Number(existing.dispatchLeaseUntil) } : {}),
        ...(Number(existing.dispatchLeaseSeq || 0) > 0 ? { dispatchLeaseSeq: Number(existing.dispatchLeaseSeq) } : {}),
        ...(existing.dispatchLeaseToken ? { dispatchLeaseToken: String(existing.dispatchLeaseToken) } : {}),
        ...(retireUnsent && expectedDigest ? { retiredUnsent: true } : {}),
        ackedAt: new Date().toISOString(),
      });
      return true;
    }
    return bucket.delete(safeTurnId);
  }

  async deletePendingTurnsForSession(hostId, sessionId, { beforeRunnerEpoch } = {}) {
    const safeHostId = sanitizeId(hostId);
    const safeSessionId = sanitizeId(sessionId);
    if (!safeHostId || !safeSessionId) return 0;
    const bucket = this.pendingTurns.get(safeHostId);
    if (!bucket) return 0;
    let removed = 0;
    for (const [tid, rec] of bucket.entries()) {
      if (rec && rec.sessionId === safeSessionId && (!beforeRunnerEpoch || precedesRunnerEpoch(rec, beforeRunnerEpoch))) {
        bucket.delete(tid);
        removed += 1;
      }
    }
    return removed;
  }

  async createSession({
    sessionId,
    memberId,
    hostId,
    title,
    agentType = 'dsh', adapterLabel = '', relayOnly = false,
    kind = 'direct',
    participants = null,
    participantConfigs = null,
    leadHostId = '',
    autoSummarizeAll = false,
    maxHops = 5,
    maxParallelWorkers = 5,
    projectRepo = null,
    projectId = '',
    toolkits = null,
    workspaceKey,
    workspaceId = '',
    workspaceTitle = '',
    workspacePath = '',
    dshSessionId = '',
    nativeBindingGeneration = '',
    sourceSessionId = '',
    sourceSessionTitle = '',
    sourceTurnId = '',
    workOrderId = '',
    workOrderRoomId = '',
    isSuperMaster = false,
    sessionRole = '',
    parentSuperMasterSessionId = '',
    targetWorkOrderId = '',
    targetWorkOrderRoomId = '',
    verificationRunId = '',
    preferredModel = '', previousSessionId = '', phaseNumber = 0, phaseRootSessionId = '', titleCustom = false, phaseProfile = '',
    handoverSummary = '',
    handoverRecentOffset = null,
    allowPeerMessages = false,
    blockedPeerSessionIds = [],
    azureContext = null,
    chatPreferences = null,
    queuedTurns = [],
    ifNotExists = false,
  }) {
    const id = sanitizeId(sessionId) || `s_${crypto.randomBytes(8).toString('hex')}`;
    if (ifNotExists && this.sessions.has(id)) return this.sessions.get(id);
    const now = new Date().toISOString();
    const isRoom = kind === 'room';
    const superMaster = !isRoom && (Boolean(isSuperMaster) || sessionRole === 'super_master');
    const cleanLead = sanitizeId(leadHostId);
    const cleanBlockedPeers = Array.isArray(blockedPeerSessionIds)
      ? Array.from(new Set(blockedPeerSessionIds.map((sid) => sanitizeId(sid)).filter(Boolean))).slice(0, 50)
      : [];
    const cleanPreferredModel = String(preferredModel || '').trim().slice(0, 100);
    const initialQueuedTurns = Array.isArray(queuedTurns)
      ? queuedTurns.map((item) => ({ ...item, sessionId: id }))
      : [];
    const initialQueueReceipts = initialQueuedTurns
      .filter((item) => item && item.clientItemId && item.id)
      .map((item) => ({ memberId: item.createdBy || memberId, clientItemId: item.clientItemId, itemId: item.id }))
      .slice(-50);
    const session = {
      ...(azureContext ? { azureContext: require('./azureRouting').cleanContext(azureContext) } : {}),
      sessionId: id,
      memberId,
      hostId,
      agentType, ...sessionCloudFields({ adapterLabel, relayOnly, isRoom, isSuperMaster: superMaster }),
      kind: isRoom ? 'room' : 'direct',
      ...(superMaster ? {
        isSuperMaster: true,
        runnerEpoch: 1,
        activeRunner: { hostId, runnerEpoch: 1 },
        hostWatermarks: {},
        previousSessionId: sanitizeId(previousSessionId),
        ...buildStoredHandover(previousSessionId, handoverSummary, handoverRecentOffset),
        sessionRole: INTERNAL_SUPER_MASTER_ROLES.includes(sessionRole) ? sessionRole : 'super_master',
        ...(INTERNAL_SUPER_MASTER_ROLES.includes(sessionRole) ? {
          hidden: true, localEditPolicy: 'orchestrate_only',
          parentSuperMasterSessionId: sanitizeId(parentSuperMasterSessionId),
          targetWorkOrderId: sanitizeId(targetWorkOrderId),
          targetWorkOrderRoomId: sanitizeId(targetWorkOrderRoomId),
          verificationRunId: sanitizeId(verificationRunId),
        } : {}),
        ...(cleanPreferredModel ? { preferredModel: cleanPreferredModel } : {}),
      } : {}),
      ...(isRoom ? {
        participants: Array.isArray(participants) ? participants.map((p) => sanitizeId(p)).filter(Boolean) : [hostId].filter(Boolean),
        participantConfigs: (participantConfigs && typeof participantConfigs === 'object' && !Array.isArray(participantConfigs)) ? participantConfigs : {},
        ...(cleanLead ? { leadHostId: cleanLead } : {}),
        autoSummarizeAll: Boolean(autoSummarizeAll),
        maxHops: Number.isFinite(Number(maxHops)) ? Math.max(0, Math.min(20, Math.floor(Number(maxHops)))) : 5,
        maxParallelWorkers: Number.isFinite(Number(maxParallelWorkers)) ? Math.max(1, Math.min(8, Math.floor(Number(maxParallelWorkers)))) : 5,
        ...(projectRepo && typeof projectRepo === 'object' ? { projectRepo } : {}),
        ...(Array.isArray(toolkits) && toolkits.length > 0 ? { toolkits } : {}),
      } : {}),
      ...(!isRoom && !superMaster && sessionRole === PROJECT_COORDINATOR_ROLE
        ? { sessionRole, projectId, projectRepo, ...(previousSessionId ? { previousSessionId: sanitizeId(previousSessionId) } : {}) }
        : require('./directPhase').directPhaseCreateFields({ isRoom, superMaster, sessionRole, previousSessionId, phaseNumber, phaseRootSessionId, titleCustom, preferredModel, phaseProfile })),
      workspaceKey: workspaceKey || memberId,
      workspaceId: String(workspaceId || '').slice(0, 80),
      workspaceTitle: String(workspaceTitle || '').slice(0, 60),
      workspacePath: String(workspacePath || '').slice(0, 260),
      dshSessionId: String(dshSessionId || '').slice(0, 100),
      ...(nativeBindingGeneration ? { nativeBindingGeneration } : {}),
      allowPeerMessages: Boolean(allowPeerMessages),
      blockedPeerSessionIds: cleanBlockedPeers,
      ...(sourceSessionId ? { sourceSessionId: sanitizeId(sourceSessionId) } : {}),
      ...(sourceSessionTitle ? { sourceSessionTitle: String(sourceSessionTitle).slice(0, 80) } : {}),
      ...(sourceTurnId ? { sourceTurnId: String(sourceTurnId).slice(0, 80) } : {}),
      ...(workOrderId ? { workOrderId: sanitizeId(workOrderId) } : {}),
      ...(workOrderRoomId ? { workOrderRoomId: sanitizeId(workOrderRoomId) } : {}),
      title: String(title || (isRoom ? 'Group Chat' : '新对话')).slice(0, 80),
      createdAt: now,
      updatedAt: now,
      lastMessagePreview: '',
      messageCount: 0,
      ...(chatPreferences && typeof chatPreferences === 'object' ? { chatPreferences } : {}),
      queuedTurns: initialQueuedTurns,
      ...(initialQueueReceipts.length > 0 ? { queueReceipts: initialQueueReceipts } : {}),
      queueEditLock: null,
      queueVersion: initialQueuedTurns.length > 0 ? 1 : 0,
      queueCollapsed: false,
    };
    await require('./azureRouting').initializeSessionAzureContext(this, session);
    if (ifNotExists && this.sessions.has(id)) return this.sessions.get(id);
    this.sessions.set(id, session);
    return session;
  }

  async getSession(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  async listSessionsForMember(memberId, includeAll = false, { sweepAfterId, limit, abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    const all = Array.from(this.sessions.values());
    const filtered = includeAll ? all : all.filter((s) => s.memberId === memberId);
    if (sweepAfterId !== undefined) return sweepMemoryPage(filtered, 'sessionId', sweepAfterId, limit);
    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async mutateSession(sessionId, mutator, { maxRetries = 8, preserveUpdatedAt = false, githubStatusLease, hubMemory = false } = {}) {
    if (!this._sessionVersions) this._sessionVersions = new Map();
    const id = sanitizeId(sessionId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const existing = this.sessions.get(id);
      if (!existing) return { session: null, result: null };
      const ver = this._sessionVersions.get(id) || 0;
      const snapshot = JSON.parse(JSON.stringify(existing));
      const memoryTurns = this.hubMemoryTurns.get(id) || {};
      const outcome = await mutator(snapshot, hubMemory ? structuredClone(memoryTurns) : undefined);
      if (!outcome || outcome.abort) {
        return { session: existing, result: outcome ? outcome.result : null };
      }
      if (this.sessions.get(id) !== existing || (this._sessionVersions.get(id) || 0) !== ver) {
        continue;
      }
      if (githubStatusLease && !githubOperations.ownsStatusLease(this.githubStatus.get(githubStatusLease.rowKey), githubStatusLease)) {
        return { session: existing, result: null };
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = { ...existing, ...patch, updatedAt: preserveUpdatedAt ? existing.updatedAt : new Date().toISOString() };
      this.sessions.set(id, updated);
      if (outcome.memoryTurns || Object.keys(memoryTurns).length) {
        this.hubMemoryTurns.set(id, require('./hubMemory').pruneMemoryTurns(outcome.memoryTurns || memoryTurns, updated));
      }
      this._sessionVersions.set(id, ver + 1);
      return { session: updated, result: outcome.result !== undefined ? outcome.result : null };
    }
    throw new Error('Concurrent session update conflict exceeded retries.');
  }

  async updateSession(sessionId, patch) {
    const { session } = await this.mutateSession(sessionId, () => ({ patch }));
    if (session) this._bumpLedgerRevision();
    return session;
  }

  async rolloverSuperMasterSession(sessionId, handoverSummary, options) {
    return rolloverSuperMasterSession(this, sessionId, handoverSummary, options);
  }

  async deleteSession(sessionId) {
    const id = sanitizeId(sessionId);
    const existed = this.sessions.delete(id);
    this.hubMemoryTurns.delete(id);
    this.messages.delete(id);
    this.workOrders.delete(id);
    for (const { outboxId } of await this.listQueueOutboxes(id)) await this.deleteQueueOutbox(id, outboxId);
    if (existed) this._bumpLedgerRevision();
    return existed;
  }

  _commitExecutor(roomId, orderId, lease) {
    const id = JSON.stringify([roomId, lease.key]);
    const record = this.workOrderDispatches.get(id);
    if (!currentExecutor(record, orderId, lease)) return false;
    this.workOrderDispatches.set(id, { ...record, committed: !lease.temporary && !lease.release });
    return true;
  }

  async createWorkOrder(roomId, workOrder, { ifAbsent = false, executor } = {}) {
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrder && workOrder.workOrderId) || `wo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = {
      ...workOrder,
      workOrderId: wid,
      roomId: rid,
      createdAt: (workOrder && workOrder.createdAt) || now,
      updatedAt: now,
    };
    let roomMap = this.workOrders.get(rid);
    if (!roomMap) {
      roomMap = new Map();
      this.workOrders.set(rid, roomMap);
    }
    const key = `${rid}:${wid}`;
    if (ifAbsent && roomMap.has(wid)) return null;
    const guard = this._wakeCheckpointGuards.get(key);
    if (guard) {
      await invalidateWakeCheckpoint(this, guard);
      if (this._wakeCheckpointGuards.get(key) !== guard) throw new Error('Concurrent work order replacement conflict.');
    }
    if (executor && !this._commitExecutor(rid, wid, executor)) return null;
    roomMap.set(wid, JSON.parse(JSON.stringify(record)));
    this._wakeCheckpointGuards.delete(key);
    this._workOrderVersions.set(key, (this._workOrderVersions.get(key) || 0) + 1);
    this._bumpLedgerRevision();
    return JSON.parse(JSON.stringify(record));
  }

  async getWorkOrder(roomId, workOrderId) {
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    const roomMap = this.workOrders.get(rid);
    const rec = roomMap ? roomMap.get(wid) : null;
    return rec ? JSON.parse(JSON.stringify(rec)) : null;
  }

  async listQueuedClaimRefs(hostId, limit, { abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    return [...this.workOrders.values()].flatMap((orders) => [...orders.values()])
      .filter((order) => queuedClaimHostIds(order).includes(hostId))
      .sort((a, b) => a.roomId.localeCompare(b.roomId) || a.workOrderId.localeCompare(b.workOrderId))
      .slice(0, limit).map(({ roomId, workOrderId, createdBy }) => ({ roomId, workOrderId, memberId: createdBy?.memberId || '' }));
  }

  async listClaimFences({ abortSignal } = {}) {
    const fences = [];
    for (const orders of this.workOrders.values()) {
      for (const order of orders.values()) {
        abortSignal?.throwIfAborted();
        const fence = claimFence(order);
        if (fence) fences.push(fence);
      }
    }
    return fences;
  }

  async listWorkOrders(roomId, limit = 50, { includeAll = false, sweepAfterId, abortSignal, projection = 'full' } = {}) {
    abortSignal?.throwIfAborted();
    const rid = sanitizeId(roomId);
    const roomMap = this.workOrders.get(rid);
    if (!roomMap) return [];
    if (sweepAfterId !== undefined) {
      return structuredClone(sweepMemoryPage([...roomMap.values()], 'workOrderId', sweepAfterId, limit));
    }

    return Array.from(roomMap.values())
      .map((r) => JSON.parse(JSON.stringify(r)))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, includeAll ? undefined : Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  async getWorkOrderLedgerSources(roomIds) {
    const revision = this.getLedgerRevision();
    return {
      revision,
      load: () => Promise.all(roomIds.map((id) => this.listWorkOrders(id, 200, { includeAll: true, projection: 'summary' }))),
    };
  }

  async getWorkOrderIssueLink(repo, roomId, workOrderId) {
    return issueLinks.getMemoryLink(this.workOrderIssueLinks, repo, roomId, workOrderId);
  }

  listWorkOrderIssueLinks(issue) {
    return issueLinks.listMemoryLinks(this.workOrderIssueLinks, issue);
  }

  nextIssuePatrolIssue(repo, after) {
    return issueLinks.nextMemoryPatrolIssue(this.workOrderIssueLinks, repo, after);
  }

  async getIssuePatrolCheckpoint(repo) {
    return structuredClone(this.issuePatrolCheckpoints?.get(repo) || { cursor: null, version: null });
  }

  async saveIssuePatrolCheckpoint(repo, version, cursor) {
    this.issuePatrolCheckpoints ||= new Map();
    if ((this.issuePatrolCheckpoints.get(repo)?.version ?? null) !== version) return false;
    this.issuePatrolCheckpoints.set(repo, { cursor: structuredClone(cursor), version: (version ?? 0) + 1 });
    return true;
  }

  saveWorkOrderIssueLink(input, authorize) {
    return issueLinks.saveMemoryLink(this.workOrderIssueLinks, input, authorize);
  }

  async getBulkResolveRequest(memberId, key) {
    return structuredClone(this.bulkResolveRequests.get(JSON.stringify([memberId, key])) || null);
  }

  async reserveBulkResolveRequest(memberId, key, request) {
    const id = JSON.stringify([memberId, key]);
    if (!this.bulkResolveRequests.has(id)) this.bulkResolveRequests.set(id, structuredClone(request));
    return structuredClone(this.bulkResolveRequests.get(id));
  }

  async reserveWorkOrderDispatch(roomId, dispatchKey, candidate, { allowReplace } = {}) {
    const rid = sanitizeId(roomId);
    const id = JSON.stringify([rid, String(dispatchKey || '')]);
    const existing = this.workOrderDispatches.get(id);
    if (!existing) {
      const record = structuredClone(candidate);
      this.workOrderDispatches.set(id, record);
      return { reserved: true, reservation: structuredClone(record) };
    }
    if (typeof allowReplace === 'function' && await allowReplace(structuredClone(existing))) {
      if (this.workOrderDispatches.get(id) === existing) {
        const record = structuredClone(candidate);
        this.workOrderDispatches.set(id, record);
        return { reserved: true, reservation: structuredClone(record) };
      }
      const current = this.workOrderDispatches.get(id);
      if (!current) {
        const record = structuredClone(candidate);
        this.workOrderDispatches.set(id, record);
        return { reserved: true, reservation: structuredClone(record) };
      }
      return { reserved: false, reservation: structuredClone(current) };
    }
    return { reserved: false, reservation: structuredClone(existing) };
  }

  async releaseWorkOrderDispatch(roomId, dispatchKey, workOrderId, leaseId) {
    const rid = sanitizeId(roomId);
    const id = JSON.stringify([rid, String(dispatchKey || '')]);
    const existing = this.workOrderDispatches.get(id);
    if (!existing || existing.committed || existing.workOrderId !== workOrderId || existing.leaseId !== leaseId) return false;
    this.workOrderDispatches.delete(id);
    return true;
  }

  async saveSuperMasterRun(run) {
    const runId = sanitizeId(run && run.runId) || `smr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date(Date.now()).toISOString();
    const record = {
      ...run,
      runId,
      createdAt: (run && run.createdAt) || now,
      updatedAt: now,
    };
    const snapshot = JSON.parse(JSON.stringify(record));
    this.superMasterRuns.set(runId, snapshot);
    return materializeAskReplies(JSON.parse(JSON.stringify(snapshot)), snapshot.updatedAt);
  }

  async getSuperMasterRun(runId) {
    const id = sanitizeId(runId);
    const rec = this.superMasterRuns.get(id);
    return rec ? materializeAskReplies(JSON.parse(JSON.stringify(rec)), rec.updatedAt) : null;
  }

  async reserveSuperMasterAsk(run, scopes) {
    const existing = this.superMasterRuns.get(run.runId);
    if (existing) return { existing: structuredClone(materializeAskReplies(existing, existing.updatedAt)) };
    const blocked = [];
    for (const { key, hostId } of scopes) {
      const pointer = this.superMasterAskScopes.get(key);
      if (!pointer) continue;
      const previous = this.superMasterRuns.get(pointer);
      const current = previous && materializeAskReplies(previous, previous.updatedAt);
      if (!sourceScopeCanAdvance(current, hostId, run)) blocked.push(pointer);
    }
    if (blocked.length) return { blocked: [...new Set(blocked)] };
    for (const { key } of scopes) this.superMasterAskScopes.set(key, run.runId);
    return { created: await this.saveSuperMasterRun(run) };
  }

  async mutateSuperMasterRun(runId, mutator, { maxRetries = SUPER_MASTER_RUN_CAS_ATTEMPTS } = {}) {
    const id = sanitizeId(runId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const existing = this.superMasterRuns.get(id);
      if (!existing) return null;
      const current = materializeAskReplies(JSON.parse(JSON.stringify(existing)), existing.updatedAt);
      const next = await mutator(current);
      if (this.superMasterRuns.get(id) !== existing) continue;
      if (!next) return current;
      return this.saveSuperMasterRun(next);
    }
    throw new Error('Concurrent Super Master run update conflict exceeded retries.');
  }

  async listSuperMasterRuns(sessionId = '', limit = 30) {
    const sid = sanitizeId(sessionId);
    const items = Array.from(this.superMasterRuns.values())
      .filter((r) => !sid || r.superMasterSessionId === sid)
      .map((r) => materializeAskReplies(JSON.parse(JSON.stringify(r)), r.updatedAt))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  async getSuperMasterPolicy(memberId) {
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    const rec = this.superMasterPolicies.get(mid);
    return rec ? JSON.parse(JSON.stringify(rec)) : null;
  }

  async listSuperMasterMemory(memberId) {
    const items = this.superMasterMemory.get(superMasterMemoryPartition(memberId)) || [];
    return structuredClone(items);
  }

  async listHubMemoryProposals(memberId) {
    return structuredClone(this.hubMemoryProposals.get(superMasterMemoryPartition(memberId)) || []);
  }

  async getHubMemory(memberId, memoryId) {
    const items = this.superMasterMemory.get(superMasterMemoryPartition(memberId)) || [];
    return structuredClone(items.find((item) => item.id === memoryId) || null);
  }

  async listProjects(memberId, { abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    return structuredClone(sortProjects([...(this.projects.get(projectPartition(memberId))?.values() || [])]));
  }

  async getProject(memberId, projectId, { abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    const partition = this.projects.get(projectPartition(memberId));
    const id = validateProjectId(projectId);
    return structuredClone(partition?.get(id) || null);
  }

  async saveProject(memberId, project, options) {
    const key = projectPartition(memberId);
    const partition = this.projects.get(key) || new Map();
    validateWrite(memberId, project, [...partition.values()], options);
    partition.set(project.projectId, structuredClone(project));
    this.projects.set(key, partition);
    return structuredClone(project);
  }

  async deleteProject(memberId, projectId, { expected } = {}) {
    const partition = this.projects.get(projectPartition(memberId));
    const id = validateProjectId(projectId);
    assertUnchanged(partition?.get(id) || null, expected);
    return partition?.delete(id) ?? false;
  }

  async mutateSuperMasterMemory(memberId, mutator) {
    return this._mutateMemoryPartition(memberId, (items) => {
      const next = mutator(items);
      return { items: Array.isArray(next) ? next : [next], result: Array.isArray(next) ? next[0] : next };
    });
  }

  async mutateHubMemoryProposals(memberId, runId, mutator) {
    return this._mutateMemoryPartition(memberId, mutator, { proposals: true, runId });
  }

  async _mutateMemoryPartition(memberId, mutator, { proposals = false, runId } = {}) {
    const partition = superMasterMemoryPartition(memberId);
    const receiptKey = `${partition}:${runId}`;
    const merge = (table, previous, writes) => {
      if (!writes?.length) return;
      const changed = new Set(writes.map((item) => item.id));
      table.set(partition, [...previous.filter((item) => !changed.has(item.id)), ...structuredClone(writes)]);
    };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const revision = this.hubMemoryGuards.get(partition);
      const items = this.superMasterMemory.get(partition) || [];
      const queue = proposals ? this.hubMemoryProposals.get(partition) || [] : [];
      const mutation = proposals ? mutator(structuredClone(items), structuredClone(queue),
        structuredClone(this.hubMemoryProposalReceipts.get(receiptKey))) : mutator(structuredClone(items));
      const next = typeof mutation?.then === 'function' ? await mutation : mutation;
      if (this.hubMemoryGuards.get(partition) !== revision) continue;
      merge(this.superMasterMemory, items, next.items);
      merge(this.hubMemoryProposals, queue, next.proposals);
      if (next.receipt) this.hubMemoryProposalReceipts.set(receiptKey, structuredClone(next.receipt));
      if (next.items?.length || next.proposals?.length || next.receipt) this.hubMemoryGuards.set(partition, (revision || 0) + 1);
      return structuredClone(next.result);
    }
    throw new Error('Concurrent memory update conflict exceeded retries.');
  }

  async getAzureConfig(memberId) {
    const config = this.azureConfigs.get(sanitizeId(memberId));
    return config ? sanitizeAzureConfig(config) : null;
  }

  async getGithubConfig(memberId) {
    const config = this.githubConfigs.get(sanitizeId(memberId));
    return config ? sanitizeGithubConfig(config) : null;
  }

  async saveGithubConfig(memberId, config) {
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeGithubConfig(config);
    this.githubConfigs.set(mid, safe);
    return sanitizeGithubConfig(safe);
  }

  async patchGithubConfig(memberId, patch) {
    const mid = sanitizeId(memberId);
    const current = this.githubConfigs.get(mid) || { bindings: {} };
    const changes = typeof patch === 'function' ? patch(sanitizeGithubConfig(current)) : patch;
    return changes === null ? sanitizeGithubConfig(current) : this.saveGithubConfig(mid, { ...current, ...changes });
  }

  createGithubOperation(...args) { return githubOperations.createGithubOperation(this, ...args); }
  getGithubOperation(id) { return githubOperations.getGithubOperation(this, id); }
  getActiveGithubOperation(...args) { return githubOperations.getActiveGithubOperation(this, ...args); }
  listGithubMachineOperations(ids) { return githubOperations.listGithubMachineOperations(this, ids); }
  updateGithubOperation(id, mutate) { return githubOperations.updateGithubOperation(this, id, mutate); }
  getGithubStatusRevision(...args) { return githubOperations.getGithubStatusRevision(this, ...args); }
  claimGithubStatus(...args) { return githubOperations.claimGithubStatus(this, ...args); }
  withGithubStatusLease(...args) { return githubOperations.withGithubStatusLease(this, ...args); }
  finishGithubStatus(...args) { return githubOperations.finishGithubStatus(this, ...args); }
  updateGithubProfile(...args) { return githubOperations.updateGithubProfile(this, ...args); }

  createCopilotAuthOperation(record) { return copilotAuthOperations.createCopilotAuthOperation(this, record); }
  getCopilotAuthOperation(id) { return copilotAuthOperations.getCopilotAuthOperation(this, id); }
  getActiveCopilotAuthOperation(hostId) { return copilotAuthOperations.getActiveCopilotAuthOperation(this, hostId); }
  updateCopilotAuthOperation(id, mutate) { return copilotAuthOperations.updateCopilotAuthOperation(this, id, mutate); }

  createAzureOperation(record) { return azureOperations.createAzureOperation(this, record); }
  getAzureOperation(id) { return azureOperations.getAzureOperation(this, id); }
  updateAzureOperation(id, mutate) { return azureOperations.updateAzureOperation(this, id, mutate); }

  async saveAzureConfig(memberId, config) {
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeAzureConfig(config);
    this.azureConfigs.set(mid, safe);
    return sanitizeAzureConfig(safe);
  }

  async saveSuperMasterPolicy(memberId, policy) {
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const now = new Date().toISOString();
    const record = {
      ...(policy && typeof policy === 'object' ? policy : {}),
      memberId: mid,
      updatedAt: (policy && policy.updatedAt) || now,
    };
    this.superMasterPolicies.set(mid, JSON.parse(JSON.stringify(record)));
    return JSON.parse(JSON.stringify(record));
  }

  async saveGame(game) {
    const gameId = sanitizeId(game && game.gameId) || `gm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') {
      this._gameVersions ||= new Map();
      const version = this._gameVersions.get(gameId);
      if (version !== game._storageEtag) {
        throw Object.assign(new Error('Game changed concurrently; reload and retry.'), { code: 'GAME_CONFLICT' });
      }
      this._gameVersions.set(gameId, (version || 0) + 1);
    }
    const now = new Date().toISOString();
    const record = {
      ...game,
      gameId,
      createdAt: (game && game.createdAt) || now,
      updatedAt: now,
    };
    this.games.set(gameId, JSON.parse(JSON.stringify(record)));
    const saved = JSON.parse(JSON.stringify(record));
    if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') Object.defineProperty(saved, '_storageEtag', { value: this._gameVersions.get(gameId) });
    return saved;
  }

  async getGame(gameId) {
    const id = sanitizeId(gameId);
    const rec = this.games.get(id);
    if (!rec) return null;
    const game = JSON.parse(JSON.stringify(rec));
    if (game.gameType === 'werewolf' || game.gameType === 'sandbox_rpg') Object.defineProperty(game, '_storageEtag', { value: this._gameVersions?.get(id) });
    return game;
  }

  async listGamesForMember(memberId = '', { includeAll = false, gameType = '', limit = 40 } = {}) {
    const mid = sanitizeId(memberId);
    const gtype = String(gameType || '').trim().toLowerCase();
    const items = Array.from(this.games.values())
      .filter((g) => {
        if (!includeAll && mid && g.memberId !== mid) return false;
        if (gtype && String(g.gameType || '').toLowerCase() !== gtype) return false;
        return true;
      })
      .map((g) => JSON.parse(JSON.stringify(g)))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
  }

  async deleteGame(gameId) {
    const id = sanitizeId(gameId);
    if (['werewolf', 'sandbox_rpg'].includes(this.games.get(id)?.gameType)) {
      this._gameVersions.set(id, this._gameVersions.get(id) + 1);
    }
    return this.games.delete(id);
  }

  async mutateWorkOrder(roomId, workOrderId, mutator, { maxRetries = 8, executor } = {}) {
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    const key = `${rid}:${wid}`;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      const roomMap = this.workOrders.get(rid);
      const existing = roomMap ? roomMap.get(wid) : null;
      if (!existing) return { workOrder: null, result: null };
      const ver = this._workOrderVersions.get(key) || 0;
      const guard = this._wakeCheckpointGuards.get(key);
      const snapshot = JSON.parse(JSON.stringify(existing));
      const outcome = await mutator(snapshot);
      if (!outcome || outcome.abort) {
        return { workOrder: JSON.parse(JSON.stringify(existing)), result: outcome ? outcome.result : null };
      }
      if (outcome.maintenance && guard) return { workOrder: snapshot, result: null };
      if (guard) await invalidateWakeCheckpoint(this, guard, outcome.checkpointGuard);
      if ((this._workOrderVersions.get(key) || 0) !== ver) {
        continue;
      }
      if (outcome.checkpointGuard) {
        this._wakeCheckpointGuards.set(key, outcome.checkpointGuard);
        this._workOrderVersions.set(key, ver + 1);
        return { workOrder: snapshot, result: outcome.result };
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = { ...existing, ...patch, updatedAt: outcome.maintenance ? existing.updatedAt : new Date().toISOString() };
      Object.assign(updated, closedHumanBoundaryPatch(updated));
      const claim = outcome.releaseExecutor ? { ...outcome.releaseExecutor, release: true } : executor;
      if (claim && !this._commitExecutor(rid, wid, claim)) {
        return { workOrder: structuredClone(existing), result: { staleExecutor: true } };
      }
      roomMap.set(wid, JSON.parse(JSON.stringify(updated)));
      this._wakeCheckpointGuards.delete(key);
      this._workOrderVersions.set(key, ver + 1);
      this._bumpLedgerRevision();
      return { workOrder: JSON.parse(JSON.stringify(updated)), result: outcome.result !== undefined ? outcome.result : null };
    }
    throw new Error('Concurrent work order update conflict exceeded retries.');
  }

  async appendMessage(sessionId, message, { insertOnly = false } = {}) {
    const existingSession = this.sessions.get(sessionId);
    assertSessionAllowsCloudMessage(existingSession);
    const list = this.messages.get(sessionId) || [];
    const messageId = sanitizeId(message.messageId) || `m_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const existingIdx = list.findIndex((m) => m.messageId === messageId);
    if (insertOnly && existingIdx >= 0) return { ...list[existingIdx] };
    const existingSeq = existingIdx >= 0 && Number.isInteger(list[existingIdx].seq) && list[existingIdx].seq > 0
      ? list[existingIdx].seq
      : 0;
    const explicitSeq = !insertOnly && Number.isSafeInteger(Number(message.seq)) && Number(message.seq) > 0
      ? Number(message.seq) : 0;
    const maxListSeq = list.reduce((mx, m) => Math.max(mx, Number.isInteger(m && m.seq) ? m.seq : 0), 0);
    const sessionSeq = Number.isInteger(existingSession && existingSession.messageSeq) ? existingSession.messageSeq : 0;
    const seq = existingSeq || explicitSeq || (Math.max(maxListSeq, sessionSeq, list.length) + 1);
    const replyToMeta = normalizeReplyToMeta(message.replyToMeta);
    const compactMeta = normalizeCompactMeta(message.compactMeta);
    const entry = {
      messageId,
      seq,
      sessionId,
      turnId: message.turnId || '',
      role: message.role || 'user',
      content: String(message.content || ''),
      ...messageExecutionMeta(message), ...queuedMessageFields(message),
      attachments: Array.isArray(message.attachments) ? message.attachments : [],
      ...(Array.isArray(message.artifacts) && message.artifacts.length > 0 ? { artifacts: message.artifacts } : {}), ...messageRichFields(message),
      toolEvents: Array.isArray(message.toolEvents) ? message.toolEvents : [],
      ...(message.senderType ? { senderType: String(message.senderType).slice(0, 20) } : {}),
      ...(message.senderId ? { senderId: sanitizeId(message.senderId) } : {}),
      ...(message.senderHostId ? { senderHostId: sanitizeId(message.senderHostId) } : {}),
      ...(message.senderName ? { senderName: String(message.senderName).slice(0, 60) } : {}),
      ...(message.senderAdapterType ? { senderAdapterType: sanitizeAdapterType(message.senderAdapterType, String(message.senderAdapterType).slice(0, 32)) } : {}),
      ...(message.externalSessionId ? { externalSessionId: String(message.externalSessionId).trim().slice(0, 100) } : {}),
      ...(Number.isFinite(Number(message.hopDepth)) ? { hopDepth: Math.max(0, Math.floor(Number(message.hopDepth))) } : {}),
      ...(message.replyToTurnId ? { replyToTurnId: String(message.replyToTurnId).slice(0, 80) } : {}),
      ...(message.effectiveModel ? { effectiveModel: String(message.effectiveModel).slice(0, 80) } : {}),
      ...(message.requestedModel ? { requestedModel: String(message.requestedModel).slice(0, 80) } : {}),
      ...(message.role === 'user' && message.localEditOverride === 'turn_once' ? { localEditOverride: 'turn_once' } : {}),
      ...(typeof message.modelConfirmed === 'boolean' ? { modelConfirmed: message.modelConfirmed } : {}),
      ...(message.status ? { status: String(message.status).slice(0, 20) } : {}),
      ...(message.executionError ? { executionError: String(message.executionError).slice(0, 400) } : {}),
      ...(message.dispatchMeta && typeof message.dispatchMeta === 'object' ? { dispatchMeta: message.dispatchMeta } : {}),
      ...(message.superMasterRun && typeof message.superMasterRun === 'object' ? { superMasterRun: message.superMasterRun } : {}),
      ...(compactMeta ? { compactMeta } : {}),
      ...messageResetMeta(message),
      ...(message.fromSessionId ? { fromSessionId: sanitizeId(message.fromSessionId) } : {}),
      ...(message.fromSessionTitle ? { fromSessionTitle: String(message.fromSessionTitle).slice(0, 80) } : {}),
      ...(message.fromHostId ? { fromHostId: sanitizeId(message.fromHostId) } : {}),
      ...(message.toSessionId ? { toSessionId: sanitizeId(message.toSessionId) } : {}),
      ...(message.toSessionTitle ? { toSessionTitle: String(message.toSessionTitle).slice(0, 80) } : {}),
      ...(message.toHostId ? { toHostId: sanitizeId(message.toHostId) } : {}),
      ...(message.peerMessageId ? { peerMessageId: sanitizeId(message.peerMessageId) } : {}),
      ...(message.replyToMessageId ? { replyToMessageId: sanitizeId(message.replyToMessageId) } : {}),
      ...(replyToMeta ? { replyToMeta } : {}),
      ...(message.peerDirection ? { peerDirection: String(message.peerDirection).slice(0, 24) } : {}),
      ...(message.deliveryStatus ? { deliveryStatus: String(message.deliveryStatus).slice(0, 24) } : {}),
      ...(Number.isFinite(Number(message.peerDepth)) ? { peerDepth: Math.max(0, Math.floor(Number(message.peerDepth))) } : {}),
      ...(message.peerReason ? { peerReason: String(message.peerReason).slice(0, 60) } : {}),
      ...(message.superMasterVerificationMeta && typeof message.superMasterVerificationMeta === 'object'
        ? { superMasterVerificationMeta: message.superMasterVerificationMeta }
        : {}),
      ...(message.hidden === true ? { hidden: true } : {}),
      ...(Number.isSafeInteger(message.toolCallCount) ? { toolCallCount: message.toolCallCount } : {}),
      ...(message.reasoningMeta && typeof message.reasoningMeta === 'object' && !Array.isArray(message.reasoningMeta)
        ? { reasoningMeta: message.reasoningMeta }
        : {}),
      createdAt: message.enqueuedAt ? list[existingIdx]?.createdAt || queuedMessageCreatedAt(message.createdAt, list.at(-1)?.createdAt)
        : message.createdAt || new Date().toISOString(),
    };
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else {
      list.push(entry);
    }
    this.messages.set(sessionId, list);
    const toolTelemetry = toolTelemetryProjection(entry, !message.workOrderWait && message.senderHostId);
    if (toolTelemetry) this.#messageToolTelemetry.set(entry, toolTelemetry);
    if (existingIdx >= 0 || (list.length > 1 && compareMessages(list.at(-2), entry) > 0)) list.sort(compareMessages);
    await this.mutateSession(sessionId, (latest) => ({ patch: {
      ...(!entry.hidden ? { lastMessagePreview: entry.content.slice(0, 100) } : {}),
      messageSeq: Math.max(latest.messageSeq || 0, seq),
      messageCount: list.length,
      ...(existingIdx < 0 ? contextPressurePatch(latest, entry) : {}),
    } }));
    return entry;
  }

  async getInsertedMessage(sessionId, messageId) {
    return this.getMessage(sessionId, messageId);
  }

  async updateMessageRecoveryMeta(sessionId, receipt, rawMeta) {
    const recoveryMeta = sanitizeRecoveryMeta(rawMeta);
    if (!recoveryMeta) throw new Error('Invalid message recovery metadata.');
    if (!sessionId || !receipt.messageId || !receipt.createdAt) throw new Error('Recovery receipt identity is missing.');
    const list = this.messages.get(sessionId) || [];
    const index = list.findIndex((entry) => entry.messageId === receipt.messageId && entry.createdAt === receipt.createdAt
      && (receipt.seq == null || entry.seq === receipt.seq));
    if (index < 0) throw new Error('Recovery receipt not found.');
    list[index] = { ...list[index], recoveryMeta };
  }

  async getMessage(sessionId, messageId, { createdAt } = {}) {
    const safeId = sanitizeId(messageId);
    if (!safeId) return null;
    const list = this.messages.get(sessionId) || [];
    return list.find((m) => m && m.messageId === safeId && (!createdAt || m.createdAt === createdAt)) || null;
  }

  async listMessages(sessionId, limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError(`listMessages limit must be a positive integer, received ${typeof limit}`);
    }
    const list = this.messages.get(sessionId) || [];
    return list.slice(-limit);
  }

  async listToolTelemetrySessions(since, limit) {
    return sweepMemoryPage(Array.from(this.sessions.values()).filter((session) => session.updatedAt >= since),
      'sessionId', '', limit);
  }

  async listToolTelemetryMessages(sessionId, limit) {
    return (this.messages.get(sessionId) || []).slice(-limit).reverse().map((entry) => ({
      createdAt: entry.createdAt, ...this.#messageToolTelemetry.get(entry),
    }));
  }

  async listMessagePage(sessionId, { limit = 60, before = '', after = '' } = {}) {
    const list = this.messages.get(sessionId) || [];
    if (after) {
      const cursor = list.findIndex((m) => m.messageId === after);
      if (cursor < 0) return null;
      const end = cursor + 1 + limit;
      return messagePage(list.slice(cursor + 1, end), list.length, end < list.length);
    }
    const end = before ? list.findIndex((m) => m.messageId === before) : list.length;
    if (end < 0) return null;
    const start = Math.max(0, end - limit);
    return messagePage(list.slice(start, end), list.length, start > 0);
  }

  async saveRoomArtifact(sessionId, { artifactId = '', kind = 'report', filename = 'artifact.txt', mime = 'text/plain; charset=utf-8', content = '', buffer = null, createdBy = '' } = {}) {
    const safeSid = sanitizeId(sessionId);
    if (!safeSid) throw new Error('Invalid sessionId for artifact.');
    assertSessionAllowsCloudMessage(this.sessions.get(safeSid));
    const buf = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(String(content || ''), 'utf8');
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Artifact exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`);
    }
    const id = sanitizeId(artifactId) || `art_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeName = String(filename || `${id}.txt`).replace(/[/\\]/g, '_').slice(0, 120);
    const safeKind = String(kind || 'report').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'report';
    const safeMime = String(mime || 'text/plain; charset=utf-8').slice(0, 100);
    const blobKey = `artifacts/${safeSid}/${id}`;
    const record = {
      artifactId: id,
      sessionId: safeSid,
      blobKey,
      kind: safeKind,
      filename: safeName,
      mime: safeMime,
      version: 1,
      sizeBytes: buf.length,
      sha256,
      createdBy: sanitizeId(createdBy),
      createdAt: new Date().toISOString(),
      buffer: buf,
    };
    this.blobs.set(blobKey, record);
    return {
      artifactId: record.artifactId,
      sessionId: record.sessionId,
      kind: record.kind,
      filename: record.filename,
      mime: record.mime,
      version: record.version,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
    };
  }

  async getRoomArtifact(sessionId, artifactId) {
    const safeSid = sanitizeId(sessionId);
    const safeAid = sanitizeId(artifactId);
    if (!safeSid || !safeAid) return null;
    const blobKey = `artifacts/${safeSid}/${safeAid}`;
    return this.blobs.get(blobKey) || null;
  }

  async saveAttachment({ memberId, filename, mime, buffer, relativePath = '', sessionScope = '', tvScoped = false }) {
    const { mime: safeMime, ext } = validateAttachmentBuffer(buffer, mime, filename);
    const id = `${tvScoped === true ? 'tv_' : ''}${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const blobKey = `attachments/${attachmentSegment(memberId)}/${id}`;
    const safeName = String(filename || id).slice(0, 120);
    const safeRelPath = sanitizeRelativePath(relativePath);
    this.blobs.set(blobKey, {
      blobKey,
      memberId,
      ...(sessionScope ? { sessionScope: sanitizeId(sessionScope) } : {}),
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: buffer.length,
      buffer: Buffer.from(buffer),
      createdAt: new Date().toISOString(),
    });
    return {
      attachmentId: id,
      blobKey,
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: buffer.length,
    };
  }

  async createAttachmentUploadSas({ memberId, filename, mime, size, relativePath = '' }) {
    const { mime: safeMime } = validateAttachmentMetadata({
      filename,
      mime,
      size,
      maxBytes: MAX_ATTACHMENT_BYTES,
    });
    return {
      mode: 'inline',
      maxBytes: MAX_ATTACHMENT_BYTES,
      memberId: sanitizeId(memberId),
      filename: String(filename || 'upload').slice(0, 120),
      relativePath: sanitizeRelativePath(relativePath),
      mime: safeMime,
      size: Number(size),
    };
  }

  async getAttachmentDownloadSas() {
    return null;
  }

  async getAttachment(memberId, attachmentId) {
    const blobKey = `attachments/${attachmentSegment(memberId)}/${attachmentSegment(attachmentId)}`;
    return this.blobs.get(blobKey) || null;
  }

  async createInvite({ tokenHash, memberId, deviceLabel = '', createdBy = 'owner', ttlSec = 600 }) {
    const now = Date.now();
    const record = {
      inviteId: `inv_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash,
      memberId: sanitizeId(memberId),
      deviceLabel: String(deviceLabel || '').slice(0, 60),
      createdBy: sanitizeId(createdBy, 'owner'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      consumed: false,
      consumedAt: null,
    };
    this.invites.set(tokenHash, record);
    return { ...record };
  }

  async getInvite(tokenHash) {
    const rec = this.invites.get(tokenHash);
    if (!rec) return null;
    return { ...rec };
  }

  async consumeInvite(tokenHash) {
    const rec = this.invites.get(tokenHash);
    if (!rec || rec.consumed) return false;
    if (Date.now() > Date.parse(rec.expiresAt)) return false;
    rec.consumed = true;
    rec.consumedAt = new Date().toISOString();
    this.invites.set(tokenHash, rec);
    return true;
  }

  async createHostPairingCode({
    codeHash,
    agentId = '',
    displayName = '',
    adapterType = 'copilot-cli',
    allowedMembers = ['owner'],
    createdBy = 'owner',
    ttlSec = 600,
  }) {
    const now = Date.now();
    const record = {
      pairingId: `pair_${crypto.randomBytes(6).toString('hex')}`,
      codeHash: String(codeHash || ''),
      agentId: sanitizeId(agentId),
      displayName: String(displayName || '').trim().slice(0, 60),
      adapterType: sanitizeAdapterType(adapterType, 'copilot-cli'),
      allowedMembers: Array.isArray(allowedMembers) && allowedMembers.length > 0
        ? allowedMembers.map((m) => (m === '*' ? '*' : sanitizeId(m))).filter(Boolean)
        : ['owner'],
      createdBy: sanitizeId(createdBy, 'owner'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
      consumed: false,
      consumedAt: null,
    };
    this.hostPairings.set(record.codeHash, record);
    return { ...record };
  }

  async getHostPairingCode(codeHash) {
    const rec = this.hostPairings.get(String(codeHash || ''));
    if (!rec) return null;
    return { ...rec };
  }

  async consumeHostPairingCode(codeHash) {
    const rec = this.hostPairings.get(String(codeHash || ''));
    if (!rec || rec.consumed) return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    rec.consumed = true;
    rec.consumedAt = new Date().toISOString();
    this.hostPairings.set(rec.codeHash, rec);
    return { ...rec };
  }

  async createChallenge({ challenge, type, memberId = '', inviteTokenHash = '', deviceLabel = '', ttlSec = 300 }) {
    const now = Date.now();
    const key = hashKey(challenge);
    const record = {
      challenge,
      type,
      memberId: sanitizeId(memberId),
      inviteTokenHash: String(inviteTokenHash || ''),
      deviceLabel: String(deviceLabel || '').slice(0, 60),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    this.challenges.set(key, record);
    return { ...record };
  }

  async consumeChallenge(challenge) {
    const key = hashKey(challenge);
    const rec = this.challenges.get(key);
    if (!rec) return null;
    this.challenges.delete(key);
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    return { ...rec };
  }

  async createQrLogin({ tokenHash, pollSecretHash, deviceHint = '', ttlSec = 120 }) {
    const now = Date.now();
    const record = {
      tokenHash: String(tokenHash),
      pollSecretHash: String(pollSecretHash),
      deviceHint: String(deviceHint || '').slice(0, 80),
      status: 'pending',
      approvedMemberId: '',
      consumed: false,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    this.qrLogins.set(record.tokenHash, record);
    return { ...record };
  }

  async getQrLogin(tokenHash) {
    const rec = this.qrLogins.get(String(tokenHash || ''));
    return rec ? { ...rec } : null;
  }

  async decideQrLogin(tokenHash, { approve, memberId }) {
    const rec = this.qrLogins.get(String(tokenHash || ''));
    if (!rec || rec.status !== 'pending' || rec.consumed) return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    rec.status = approve ? 'approved' : 'rejected';
    rec.approvedMemberId = approve ? sanitizeId(memberId) : '';
    rec.decidedAt = new Date().toISOString();
    this.qrLogins.set(rec.tokenHash, rec);
    return { ...rec };
  }

  async consumeQrLogin(tokenHash, pollSecretHash) {
    const rec = this.qrLogins.get(String(tokenHash || ''));
    if (!rec || rec.consumed || rec.status !== 'approved') return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    const a = Buffer.from(String(rec.pollSecretHash || ''), 'utf8');
    const b = Buffer.from(String(pollSecretHash || ''), 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    rec.consumed = true;
    rec.consumedAt = new Date().toISOString();
    this.qrLogins.set(rec.tokenHash, rec);
    return { ...rec };
  }

  async savePasskey({ credentialId, memberId, publicKeyJwk, alg, signCount = 0, deviceLabel = '', transports = [] }) {
    const now = new Date().toISOString();
    const record = {
      credentialId: String(credentialId),
      memberId: sanitizeId(memberId),
      publicKeyJwk,
      alg: Number(alg || -7),
      signCount: Number(signCount || 0),
      deviceLabel: String(deviceLabel || '未命名设备').slice(0, 60),
      transports: Array.isArray(transports) ? transports.map(String) : [],
      createdAt: now,
      lastUsedAt: now,
    };
    this.passkeys.set(hashKey(credentialId), record);
    return { ...record };
  }

  async getPasskey(credentialId) {
    const rec = this.passkeys.get(hashKey(credentialId));
    return rec ? { ...rec } : null;
  }

  async listPasskeys(memberId = null) {
    const all = Array.from(this.passkeys.values()).map((r) => ({ ...r }));
    const filtered = memberId ? all.filter((r) => r.memberId === sanitizeId(memberId)) : all;
    return filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updatePasskeyUsage(credentialId, signCount) {
    const key = hashKey(credentialId);
    const rec = this.passkeys.get(key);
    if (!rec) return null;
    rec.signCount = Number(signCount || rec.signCount || 0);
    rec.lastUsedAt = new Date().toISOString();
    this.passkeys.set(key, rec);
    return { ...rec };
  }

  async deletePasskey(credentialId) {
    return this.passkeys.delete(hashKey(credentialId));
  }

  async saveAgentNode({ agentId, displayName, adapterType = 'dsh', adapterLabel, capabilities, tokenHash, allowedMembers = [], hiddenWorkspaces, enabled, roles, mutedDefects, defaultCopilotAccount }) {
    const id = sanitizeId(agentId);
    if (!id) throw new Error('Invalid agentId.');
    const now = new Date().toISOString();
    const prev = this.agentNodes.get(id);
    const { sanitizeCopilotAccountLogin } = require('./copilotQuota');
    const cleanDefaultAcct = defaultCopilotAccount !== undefined
      ? sanitizeCopilotAccountLogin(defaultCopilotAccount)
      : sanitizeCopilotAccountLogin(prev && prev.defaultCopilotAccount);
    const record = {
      agentId: id,
      enabled: enabled === undefined ? !(prev && prev.enabled === false) : enabled === true,
      displayName: String(displayName || id).slice(0, 60),
      ...agentNodeCloudFields({ adapterType, adapterLabel, capabilities }, prev),
      tokenHash: tokenHash || (prev && prev.tokenHash) || '',
      allowedMembers: Array.isArray(allowedMembers)
        ? Array.from(new Set(allowedMembers.map((m) => (m === '*' ? '*' : sanitizeId(m))).filter(Boolean)))
        : [],
      hiddenWorkspaces: hiddenWorkspaces !== undefined
        ? sanitizeHiddenWorkspaces(hiddenWorkspaces)
        : sanitizeHiddenWorkspaces(prev && prev.hiddenWorkspaces),
      ...(cleanDefaultAcct ? { defaultCopilotAccount: cleanDefaultAcct } : {}),
      createdAt: (prev && prev.createdAt) || now,
      updatedAt: now,
      tokenRotatedAt: tokenHash ? now : ((prev && prev.tokenRotatedAt) || now),
      roles: sanitizeAgentLabels(roles === undefined ? prev && prev.roles : roles),
      mutedDefects: sanitizeAgentLabels(mutedDefects === undefined ? prev && prev.mutedDefects : mutedDefects, 'mutedDefects'),
    };
    this.agentNodes.set(id, record);
    this._bumpLedgerRevision();
    return { ...record };
  }

  async getAgentNode(agentId) {
    const rec = this.agentNodes.get(sanitizeId(agentId));
    return rec ? { ...rec } : null;
  }

  async mutateAgentMutedDefects(agentId, mutate) {
    const node = this.agentNodes.get(agentId);
    if (!node) return null;
    const current = node.mutedDefects || [];
    const mutedDefects = mutate(current);
    if (mutedDefects !== current) {
      this.agentNodes.set(agentId, { ...node, mutedDefects, updatedAt: new Date().toISOString() });
      this._bumpLedgerRevision();
    }
    return mutedDefects;
  }

  async listAgentNodes() {
    return Array.from(this.agentNodes.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async deleteAgentNode(agentId) {
    const id = sanitizeId(agentId);
    this.hosts.delete(id);
    const deleted = this.agentNodes.delete(id);
    if (deleted) this._bumpLedgerRevision();
    return deleted;
  }

  async createShare({ tokenHash, sessionId, title, sharedBy, messages = [], ttlSec = 7 * 86400 }) {
    const now = Date.now();
    const record = {
      shareId: `shr_${crypto.randomBytes(6).toString('hex')}`,
      tokenHash,
      sessionId: sanitizeId(sessionId),
      title: String(title || '分享的对话').slice(0, 100),
      sharedBy: String(sharedBy || '管理员').slice(0, 40),
      messages: Array.isArray(messages) ? messages : [],
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSec * 1000).toISOString(),
    };
    this.shares.set(tokenHash, record);
    return { ...record };
  }

  async getShare(tokenHash) {
    const rec = this.shares.get(tokenHash);
    if (!rec) return null;
    if (Date.now() > Date.parse(rec.expiresAt)) return null;
    return { ...rec };
  }
}

Object.assign(MemoryStore.prototype, require('./turnTelemetryStore').memoryTelemetryMethods);
observeCommittedOperations(MemoryStore, { skipMutateSuperMasterRun: true });

module.exports = { MemoryStore };

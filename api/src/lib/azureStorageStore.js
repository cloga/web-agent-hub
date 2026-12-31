'use strict';

const { sanitizeAgentLabels } = require('./agentOperations');
const { closedHumanBoundaryPatch } = require('./humanBoundaryGate');
const crypto = require('node:crypto');
const { PROJECT_COORDINATOR_ROLE, sanitizeId } = require('./protocol');
const projects = require('./projectStorage');
const { sanitizeAzureAuth, sanitizeAzureConfig } = require('./azureAuth');
const azureOperations = require('./azureOperations');
const { sanitizeGithubAuth, sanitizeGithubConfig, sanitizeStoredGithubConfig, githubConfigForStorage } = require('./githubAuth');
const githubOperations = require('./githubOperations');
const copilotAuthOperations = require('./copilotAuthOperations');
const issueLinks = require('./workOrderIssueLinks');
const { normalizeHostCapacity, mergeStoredHostTelemetry, fleetHeartbeatEvidence } = require('./hostCapacity');
const { nextCopilotAuth } = require('./hostCopilotAuth');
const { nextTurnInventory } = require('./turnLiveness');
const anomalyInbox = require('./anomalyInbox');
const { roomSweepSignal, roomSweepStorageOptions } = require('./roomSweepDeadline');
const messageIndex = require('./messageTableIndex');
const { WorkOrderLedgerIndex, writeOrder } = require('./workOrderLedgerIndex');
const { AzureLedgerPageCache } = require('./ledgerSnapshotCache');
const { getRow } = require('./tablePagination');
const { CLAIM_HOST_FIELDS, workOrderClaimFields, claimFence } = require('./workOrderClaim');
const { toolTelemetryProjection } = require('./toolTelemetry');
const { packMessagePayloadForTable, packSessionPayloadForTable, unpackMessagePayloadFromTable, readJsonRowPayload, saveJsonRowEntity } = require('./tablePayload');
const {
  hasPendingLeaseFence, pendingTurnDigest, precedesRunnerEpoch, canReclaimUnsentTurn,
  invalidateWakeCheckpoint, pendingLeaseCompare, readPersistedHost, readHostCordon, nextHostCordon, updateHostLag, sanitizeHostCapabilities,
  superMasterMemoryPartition, TABLES, BLOB_CONTAINER, MAX_ATTACHMENT_BYTES, MAX_DIRECT_ATTACHMENT_BYTES,
  messagePage, contextPressurePatch, messageResetMeta, sanitizeRecoveryMeta, messageExecutionMeta,
  sanitizeRelativePath, validateAttachmentMetadata, validateAttachmentBuffer, buildContentDisposition,
  normalizeBlobPublicBaseUrl, rewriteBlobPublicUrl, parseStorageConnectionString, escapeOdata, hashKey,
  SUPER_MASTER_RUN_CAS_ATTEMPTS, nextAskRuntimeFence, materializeAskReplies, sourceScopeCanAdvance,
  serializeSuperMasterRunEntity, fitWorkOrderRecordToBudget, fitHostRecordToBudget,
  WORK_ORDER_BLOB_READ_CONCURRENCY, WORK_ORDER_INBOX_PR_IDENTITY_VERSION, buildWorkOrderListSummary,
  serializeWorkOrderListSummary, mapWithConcurrency, sanitizeHiddenWorkspaces,
  normalizeReplyToMeta, normalizeCompactMeta, rolloverSuperMasterSession, buildStoredHandover,
  ROOM_BATCH_SWEEP_ROW, planRoomBatchSweepClaim, QUEUE_OUTBOX_CLEANUP_ROW, POST_MERGE_DEPLOY_ROW,
  WATCH_BATCH_PARTITION, MAX_WATCH_BATCH_RECORDS, INTERNAL_SUPER_MASTER_ROLES, watchBatchProperties,
  dispatchAddress, currentExecutor, sweepTableRows, observeCommittedOperations,
} = require('./storeShared');
const { sanitizeAdapterType, sanitizeHostModels, messageRichFields, sessionCloudFields, agentNodeCloudFields, hostUpsertCloudFields, assertSessionAllowsCloudMessage } = require('./cloudAgentSanitizers');
const BRANDING_ROW = { partitionKey: 'maintenance', rowKey: 'branding' }, DEVICE_REGISTRY_ROW = { partitionKey: 'devices', rowKey: 'registry' };
const HUMAN_DECISIONS_ROW = { partitionKey: 'decisions', rowKey: 'human-decisions' }, CAPABILITY_VAULT_ROW = { partitionKey: 'vault', rowKey: 'capabilities' };

class AzureStorageStore {
  async _getJsonRow({ partitionKey, rowKey }, label) {
    await this._ensureInit();
    try {
      const entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
      if (!entity.etag || entity.etag === '*') throw new Error(`${label} require a storage ETag.`);
      return { etag: entity.etag, value: JSON.parse(await readJsonRowPayload(entity, this.blobContainer, label)) };
    } catch (error) { if (error.statusCode === 404) return null; throw error; }
  }
  async _saveJsonRow(rowKeyObj, expectedEtag, value) {
    await this._ensureInit();
    return saveJsonRowEntity(this.sessionsTable, rowKeyObj, expectedEtag, value, this.blobContainer);
  }
  getBrandingSettings() { return this._getJsonRow(BRANDING_ROW, 'Branding settings'); }
  saveBrandingSettings(expectedEtag, value) { return this._saveJsonRow(BRANDING_ROW, expectedEtag, value); }
  async getDeviceRegistry() { return (await this._getJsonRow(DEVICE_REGISTRY_ROW, 'Device registry')) || { etag: undefined, value: { devices: {} } }; }
  saveDeviceRegistry(expectedEtag, value) { return this._saveJsonRow(DEVICE_REGISTRY_ROW, expectedEtag, value); }
  async getHumanDecisions() { return (await this._getJsonRow(HUMAN_DECISIONS_ROW, 'Human decisions')) || { etag: undefined, value: { items: {} } }; }
  saveHumanDecisions(expectedEtag, value) { return this._saveJsonRow(HUMAN_DECISIONS_ROW, expectedEtag, value); }
  async getCapabilityVault() { return (await this._getJsonRow(CAPABILITY_VAULT_ROW, 'Capability vault')) || { etag: undefined, value: { keys: {} } }; }
  async saveCapabilityVault(expectedEtag, value) { return (await this._saveJsonRow(CAPABILITY_VAULT_ROW, expectedEtag, value)) ? (this._capabilityVaultVersion = (this._capabilityVaultVersion || 0) + 1, true) : false; }
  async getCapabilityUsage(dateKey) { return (await this._getJsonRow({ partitionKey: 'cap-usage', rowKey: dateKey }, 'Capability usage')) || { etag: undefined, value: { dateUtc: dateKey, buckets: {} } }; }
  async saveCapabilityUsage(dateKey, expectedEtag, value) { return (await this._saveJsonRow({ partitionKey: 'cap-usage', rowKey: dateKey }, expectedEtag, value)) ? (this._capabilityUsageVersion = (this._capabilityUsageVersion || 0) + 1, true) : false; }

  async getWatchBatchSet(sessionId) {
    await this._ensureInit();
    try {
      const row = await this.sessionsTable.getEntity(WATCH_BATCH_PARTITION, sessionId);
      if (!row.etag || row.etag === '*') throw new Error('WatchBatch requires a storage ETag.');
      const batches = [];
      for (let i = 0; i < MAX_WATCH_BATCH_RECORDS && row[`batch${i}`]; i++) {
        batches.push(JSON.parse(row[`batch${i}`]));
      }
      return { batches, etag: row.etag };
    } catch (error) {
      if (error.statusCode === 404) return { batches: [], etag: undefined };
      throw error;
    }
  }

  async saveWatchBatchSet(sessionId, batches, expectedEtag) {
    await this._ensureInit();
    const row = { partitionKey: WATCH_BATCH_PARTITION, rowKey: sessionId,
      active: batches.some((batch) => batch.status === 'active'), ...watchBatchProperties(batches) };
    try {
      if (expectedEtag === undefined) await this.sessionsTable.createEntity(row);
      else await this.sessionsTable.updateEntity(row, 'Replace', { etag: expectedEtag });
      return true;
    } catch (error) {
      if (error.statusCode === (expectedEtag === undefined ? 409 : 412)) return false;
      throw error;
    }
  }

  async listActiveWatchBatchSessions({ afterId = '', limit = 3 } = {}) {
    await this._ensureInit();
    const ids = [];
    for await (const row of sweepTableRows(this.sessionsTable,
      `PartitionKey eq '${WATCH_BATCH_PARTITION}' and active eq true`, afterId, limit, roomSweepSignal())) {
      ids.push(row.rowKey);
      if (ids.length >= limit) break;
    }
    return ids;
  }

  async getPostMergeDeployBatch() {
    await this._ensureInit();
    try {
      const { etag, payloadJson } = await this.sessionsTable.getEntity(POST_MERGE_DEPLOY_ROW.partitionKey, POST_MERGE_DEPLOY_ROW.rowKey);
      if (!etag || etag === '*') throw new Error('Deploy batch requires a storage ETag.');
      return { etag, value: JSON.parse(payloadJson) };
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async savePostMergeDeployBatch(expectedEtag, value) {
    await this._ensureInit();
    const row = { ...POST_MERGE_DEPLOY_ROW, payloadJson: JSON.stringify(value) };
    try {
      if (expectedEtag === undefined) await this.sessionsTable.createEntity(row);
      else await this.sessionsTable.updateEntity(row, 'Replace', { etag: expectedEtag });
      return true;
    } catch (error) {
      if (error.statusCode === (expectedEtag === undefined ? 409 : 412)) return false;
      throw error;
    }
  }

  // One overwriteable slot per host, shared by all Function instances. No new resource or business record.
  async getProtocolProbe(hostId, { readOnly = false } = {}) {
    if (!readOnly) await this._ensureInit();
    try {
      const row = await this.sessionsTable.getEntity('protocol-probe', hostId);
      return { etag: row.etag, value: JSON.parse(row.payloadJson) };
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async saveProtocolProbe(hostId, expectedEtag, value) {
    await this._ensureInit();
    const row = { partitionKey: 'protocol-probe', rowKey: hostId, payloadJson: JSON.stringify(value) };
    try {
      if (expectedEtag === undefined) await this.sessionsTable.createEntity(row);
      else await this.sessionsTable.updateEntity(row, 'Replace', { etag: expectedEtag });
      return true;
    } catch (error) {
      if (error.statusCode === 409 || error.statusCode === 412) return false;
      throw error;
    }
  }

  async _getRoomBatchSweepEntity() {
    await this._ensureInit();
    try { return await this.sessionsTable.getEntity(ROOM_BATCH_SWEEP_ROW.partitionKey, ROOM_BATCH_SWEEP_ROW.rowKey); }
    catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async claimRoomBatchSweep(nowMs, leaseUntil, { baseRetryOnly = false } = {}) {
    const previous = await this._getRoomBatchSweepEntity();
    const cursorJson = previous?.cursorJson ?? 'null';
    const claim = planRoomBatchSweepClaim(JSON.parse(cursorJson), nowMs, {
      notBefore: Date.parse(previous?.notBefore) || 0,
      retryReady: previous?.retryReady === true, nextScanAt: previous?.nextScanAt, baseRetryOnly,
    });
    if (!claim) return false;
    const entity = { ...ROOM_BATCH_SWEEP_ROW, notBefore: new Date(leaseUntil).toISOString(), cursorJson,
      ...(baseRetryOnly ? { nextScanAt: claim.nextScanAt } : {}) };
    try {
      if (previous) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: previous.etag });
      else await this.sessionsTable.createEntity(entity);
      return claim;
    } catch (error) {
      if (error.statusCode === (previous ? 412 : 409)) return false;
      throw error;
    }
  }

  async finishRoomBatchSweep(leaseUntil, nextAt, cursor = null) {
    const previous = await this._getRoomBatchSweepEntity();
    if (Date.parse(previous?.notBefore) !== leaseUntil) return false;
    try {
      await this.sessionsTable.updateEntity({
        ...ROOM_BATCH_SWEEP_ROW, notBefore: new Date(nextAt).toISOString(), cursorJson: JSON.stringify(cursor),
        retryReady: Boolean(cursor?.baseRetries?.length),
      }, 'Replace', { etag: previous.etag });
      return true;
    } catch (error) {
      if (error.statusCode === 412) return false;
      throw error;
    }
  }

  async _getQueueOutboxCleanupEntity() {
    await this._ensureInit();
    try {
      return await this.sessionsTable.getEntity(
        QUEUE_OUTBOX_CLEANUP_ROW.partitionKey,
        QUEUE_OUTBOX_CLEANUP_ROW.rowKey,
      );
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async claimQueueOutboxCleanup(nowMs, leaseUntil) {
    const previous = await this._getQueueOutboxCleanupEntity();
    const prevNotBefore = Date.parse(previous?.notBefore || '');
    if (Number.isFinite(prevNotBefore) && prevNotBefore > nowMs) {
      return { claimed: false, notBefore: prevNotBefore };
    }
    const entity = { ...QUEUE_OUTBOX_CLEANUP_ROW, notBefore: new Date(leaseUntil).toISOString() };
    try {
      if (previous) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: previous.etag });
      else await this.sessionsTable.createEntity(entity);
      return { claimed: true, notBefore: leaseUntil };
    } catch (error) {
      if (error.statusCode === (previous ? 412 : 409)) {
        const latest = await this._getQueueOutboxCleanupEntity().catch(() => null);
        const latestNotBefore = Date.parse(latest?.notBefore || '');
        return { claimed: false, notBefore: Number.isFinite(latestNotBefore) ? latestNotBefore : leaseUntil };
      }
      throw error;
    }
  }

  async finishQueueOutboxCleanup(leaseUntil, nextAt) {
    const previous = await this._getQueueOutboxCleanupEntity();
    if (Date.parse(previous?.notBefore || '') !== leaseUntil) return false;
    try {
      await this.sessionsTable.updateEntity({
        ...QUEUE_OUTBOX_CLEANUP_ROW, notBefore: new Date(nextAt).toISOString(),
      }, 'Replace', { etag: previous.etag });
      return true;
    } catch (error) {
      if (error.statusCode === 412) return false;
      throw error;
    }
  }

  async _getMemberDocEntity(partitionKey, memberId) {
    await this._ensureInit();
    try { return await this.sessionsTable.getEntity(partitionKey, memberId); }
    catch (error) { if (error.statusCode === 404) return null; throw error; }
  }
  async _saveMemberDoc(partitionKey, memberId, revision, payload) {
    const previous = await this._getMemberDocEntity(partitionKey, memberId);
    if ((previous?.revision ?? 0) !== revision) return false;
    const entity = { partitionKey, rowKey: memberId, revision: revision + 1, payloadJson: JSON.stringify(payload) };
    try {
      if (previous) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: previous.etag });
      else await this.sessionsTable.createEntity(entity);
      return true;
    } catch (error) { if (error.statusCode === (previous ? 412 : 409)) return false; throw error; }
  }
  async getSessionFavorites(memberId) {
    const entity = await this._getMemberDocEntity('session-favorites', memberId);
    return entity ? { revision: entity.revision, refs: JSON.parse(entity.payloadJson) } : { revision: 0, refs: [] };
  }
  async saveSessionFavorites(memberId, revision, refs) { return this._saveMemberDoc('session-favorites', memberId, revision, refs); }
  async getChatPreferenceDefaults(memberId) {
    const entity = await this._getMemberDocEntity('chat-preference-defaults', memberId);
    return entity ? { revision: entity.revision, entries: JSON.parse(entity.payloadJson) } : { revision: 0, entries: {} };
  }
  async saveChatPreferenceDefaults(memberId, revision, entries) { return this._saveMemberDoc('chat-preference-defaults', memberId, revision, entries); }

  async recordAnomaly(input, now = Date.now()) {
    await this._ensureInit();
    const record = anomalyInbox.normalizeAnomaly(input, now);
    for (let attempt = 0; attempt < 8; attempt++) {
      let old;
      try { old = await this.sessionsTable.getEntity('anomaly', record.anomalyId); }
      catch (error) { if (error.statusCode !== 404) throw error; }
      const previous = old ? JSON.parse(old.payloadJson) : null;
      if (previous && record.category === anomalyInbox.ISSUE_PATROL_CATEGORY) return previous;
      const next = { ...record, occurrences: (previous?.occurrences || 0) + 1, firstSeenAt: previous?.firstSeenAt || record.firstSeenAt };
      const entity = { partitionKey: 'anomaly', rowKey: record.anomalyId, payloadJson: JSON.stringify(next) };
      try {
        if (old) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: old.etag });
        else await this.sessionsTable.createEntity(entity);
      } catch (error) {
        if ([409, 412].includes(error.statusCode)) continue;
        throw error;
      }
      const records = [];
      for await (const row of this.sessionsTable.listEntities({ queryOptions: { filter: "PartitionKey eq 'anomaly'" } })) {
        records.push({ row, record: JSON.parse(row.payloadJson) });
      }
      records.sort((a, b) => b.record.lastSeenAt.localeCompare(a.record.lastSeenAt));
      for (let i = 0; i < records.length; i++) {
        const { row, record: r } = records[i];
        if (i < anomalyInbox.MAX_RECORDS && Date.parse(r.lastSeenAt) >= now - anomalyInbox.TTL_MS) continue;
        try { await this.sessionsTable.deleteEntity('anomaly', row.rowKey, { etag: row.etag }); }
        catch (error) { if (![404, 412].includes(error.statusCode)) throw error; }
      }
      return next;
    }
    throw new Error('Concurrent anomaly update exceeded retries.');
  }

  async listAnomalies() {
    await this._ensureInit();
    const records = [];
    for await (const row of this.sessionsTable.listEntities({ queryOptions: { filter: "PartitionKey eq 'anomaly'" } })) {
      const record = JSON.parse(row.payloadJson);
      if (Date.parse(record.lastSeenAt) >= Date.now() - anomalyInbox.TTL_MS) records.push(record);
    }
    return records;
  }

  async enablePatrolPreset(memberId, task) {
    await this._ensureInit();
    const partitionKey = `patrol_${sanitizeId(memberId)}`;
    try { await this.sessionsTable.createEntity({ partitionKey, rowKey: task.taskId, payloadJson: JSON.stringify(task) }); }
    catch (error) { if (error.statusCode !== 409) throw error; }
    return JSON.parse((await this.sessionsTable.getEntity(partitionKey, task.taskId)).payloadJson);
  }

  async listPatrolPresets(memberId) {
    await this._ensureInit();
    const tasks = [];
    for await (const row of this.sessionsTable.listEntities({ queryOptions: { filter: `PartitionKey eq 'patrol_${sanitizeId(memberId)}'` } })) tasks.push(JSON.parse(row.payloadJson));
    return tasks;
  }
  createAzureOperation(record) { return azureOperations.createAzureOperation(this, record); }
  getAzureOperation(id) { return azureOperations.getAzureOperation(this, id); }
  updateAzureOperation(id, mutate) { return azureOperations.updateAzureOperation(this, id, mutate); }

  constructor(connectionString, { blobPublicBaseUrl = '' } = {}) {
    const { TableClient } = require('@azure/data-tables');
    const { BlobServiceClient, StorageSharedKeyCredential } = require('@azure/storage-blob');
    this.hostsTable = TableClient.fromConnectionString(connectionString, TABLES.HOSTS, roomSweepStorageOptions);
    this.sessionsTable = TableClient.fromConnectionString(connectionString, TABLES.SESSIONS, roomSweepStorageOptions);
    this.messagesTable = TableClient.fromConnectionString(connectionString, TABLES.MESSAGES, roomSweepStorageOptions);
    this.authTable = TableClient.fromConnectionString(connectionString, TABLES.AUTH, roomSweepStorageOptions);
    this.blobContainer = BlobServiceClient.fromConnectionString(connectionString).getContainerClient(BLOB_CONTAINER);
    const { accountName, accountKey } = parseStorageConnectionString(connectionString);
    this.storageCredential = accountName && accountKey
      ? new StorageSharedKeyCredential(accountName, accountKey)
      : null;
    this.blobPublicBaseUrl = normalizeBlobPublicBaseUrl(blobPublicBaseUrl);
    this._initialized = false;
    this._ledgerRevision = 0;
  }

  getLedgerRevision() {
    return this._ledgerRevision;
  }

  _bumpLedgerRevision() {
    this._ledgerRevision += 1;
  }

  async _ensureInit() {
    if (this._initialized) return;
    const abortSignal = roomSweepSignal();
    await Promise.all([
      this.hostsTable.createTable().catch(() => {}),
      this.sessionsTable.createTable().catch(() => {}),
      this.messagesTable.createTable().catch(() => {}),
      this.authTable.createTable().catch(() => {}),
      this.blobContainer.createIfNotExists({ abortSignal }).catch(() => {}),
    ]);
    abortSignal?.throwIfAborted();
    this._initialized = true;
  }

  async upsertHost(host, { maxRetries = 8, onCommitted, isUpdateAvailable, authOnly = false, authObservedAtMs = Date.now() } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(host.hostId);
    const supportsCas = typeof this.hostsTable?.updateEntity === 'function'
      && typeof this.hostsTable?.createEntity === 'function';
    const buildEntity = (existing) => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const parsed = existing ? readPersistedHost(JSON.parse(existing.payloadJson || '{}')) : {};
      const cordon = readHostCordon(existing);
      const { adapterType, adapterLabelField } = hostUpsertCloudFields(host, parsed);
      const auth = adapterType === 'copilot-cli' ? nextCopilotAuth(parsed, host.copilotAuthStatus, authObservedAtMs) : null;
      if (authOnly) {
        if (!auth || !existing) return null;
        if (!supportsCas || !existing.etag || existing.etag === '*') throw new Error('Host auth update requires a storage ETag.');
        const record = fitHostRecordToBudget({ ...parsed, ...auth });
        return { previous: { ...parsed, ...cordon }, record: { ...record, ...cordon }, entity: {
          partitionKey: 'host', rowKey: safeHostId, lastSeenAt: existing.lastSeenAt, ...cordon,
          payloadJson: JSON.stringify(record),
        } };
      }
      const askRuntimeFenceAt = nextAskRuntimeFence(host, parsed, nowMs);
      if (askRuntimeFenceAt === null) return null;
      const workspaceTree = Array.isArray(host.workspaceTree)
        ? host.workspaceTree
        : (Array.isArray(parsed.workspaceTree) ? parsed.workspaceTree : []);
      const mcpServers = Array.isArray(host.mcpServers)
        ? host.mcpServers
        : (Array.isArray(parsed.mcpServers) ? parsed.mcpServers : []);
      const scheduledTasks = Array.isArray(host.scheduledTasks)
        ? host.scheduledTasks
        : (Array.isArray(parsed.scheduledTasks) ? parsed.scheduledTasks : []);
      const azureAuth = Object.hasOwn(host, 'azureAuth')
        ? sanitizeAzureAuth(host.azureAuth)
        : sanitizeAzureAuth(parsed.azureAuth);
      const githubAuth = Object.hasOwn(host, 'githubAuth')
        ? sanitizeGithubAuth(host.githubAuth)
        : sanitizeGithubAuth(parsed.githubAuth);
      const controlPlane = Object.hasOwn(host, 'controlPlane')
        ? host.controlPlane
        : parsed.controlPlane;
      const capabilities = Object.hasOwn(host, 'capabilities')
        ? sanitizeHostCapabilities(host.capabilities)
        : parsed.capabilities;
      const hasCapacityInput = ['busy', 'activeTurnsCount', 'queuedTurnsCount', 'draining', 'drainingSessionIds',
        'activeSessionIds', 'activeTurnIds']
        .some((field) => Object.hasOwn(host, field) && host[field] !== undefined);
      const capacity = hasCapacityInput ? normalizeHostCapacity(host) : normalizeHostCapacity(parsed);
      const updateStatus = Object.hasOwn(host, 'updateStatus') ? host.updateStatus : parsed.updateStatus;
      const startedAtSource = Object.hasOwn(host, 'startedAt') ? host.startedAt : parsed.startedAt;
      const askRuntimeId = Object.hasOwn(host, 'askRuntimeId') ? host.askRuntimeId : parsed.askRuntimeId;
      const merged = {
        hostId: safeHostId,
        displayName: String(host.displayName || parsed.displayName || host.hostId).slice(0, 60),
        adapterType, ...adapterLabelField,
        ...(adapterType === 'copilot-cli' ? {
          copilotAuthStatus: parsed.copilotAuthStatus,
          copilotAuthObservedAt: parsed.copilotAuthObservedAt,
          copilotAuthFailedAt: parsed.copilotAuthFailedAt,
          ...auth,
        } : {}),
        status: String(host.status || parsed.status || 'online'),
        ...capacity,
        ...fleetHeartbeatEvidence(host, parsed),
        ...mergeStoredHostTelemetry(parsed, host, nowMs),
        activeSessionIds: host.activeSessionIds ?? null, activeTurnIds: host.activeTurnIds ?? null,
        turnInventoryComplete: typeof host.turnInventoryComplete === 'boolean' ? host.turnInventoryComplete : null,
        turnInventory: nextTurnInventory(host, parsed, nowMs),
        turnActivity: host.turnActivity ?? null,
        models: Array.isArray(host.models) ? sanitizeHostModels(host.models) : (Array.isArray(parsed.models) ? sanitizeHostModels(parsed.models) : []),
        ...(host.modelsSource || parsed.modelsSource ? { modelsSource: String(host.modelsSource || parsed.modelsSource).slice(0, 24) } : {}),
        workspaces: Array.isArray(host.workspaces) ? host.workspaces : (Array.isArray(parsed.workspaces) ? parsed.workspaces : []),
        workspaceTree,
        mcpServers,
        scheduledTasks,
        ...(azureAuth ? { azureAuth } : {}),
        ...(githubAuth ? { githubAuth } : {}),
        copilotQuota: Object.hasOwn(host, 'copilotQuota') ? host.copilotQuota : parsed.copilotQuota,
        copilotAccounts: Object.hasOwn(host, 'copilotAccounts') ? host.copilotAccounts : parsed.copilotAccounts,
        ...(controlPlane !== undefined ? { controlPlane } : {}),
        ...(capabilities !== undefined ? { capabilities } : {}),
        version: String(Object.hasOwn(host, 'version') ? (host.version || '') : (parsed.version || '')),
        machine: String(Object.hasOwn(host, 'machine') ? (host.machine || '') : (parsed.machine || '')).trim().slice(0, 64),
        ...(host.osPlatform || parsed.osPlatform ? { osPlatform: String(host.osPlatform || parsed.osPlatform).trim().toLowerCase().slice(0, 24) } : {}),
        ...(host.osDistro || parsed.osDistro ? { osDistro: String(host.osDistro || parsed.osDistro).trim().toLowerCase().slice(0, 24) } : {}),
        startedAt: startedAtSource ? String(startedAtSource).slice(0, 40) : null,
        ...(askRuntimeId ? { askRuntimeId } : {}),
        ...(askRuntimeFenceAt ? { askRuntimeFenceAt } : {}),
        ...(updateStatus ? { updateStatus } : {}),
        ...(Number.isSafeInteger(host.localSessionCount) && host.localSessionCount >= 0
          ? { localSessionCount: host.localSessionCount }
          : (Number.isSafeInteger(parsed.localSessionCount) && parsed.localSessionCount >= 0
            ? { localSessionCount: parsed.localSessionCount } : {})),
        ...(Object.hasOwn(parsed, 'updateAvailableSince') ? { updateAvailableSince: parsed.updateAvailableSince } : {}),
        lastSeenAt: now,
        updatedAt: now,
      };
      updateHostLag(merged, parsed, isUpdateAvailable);
      const record = fitHostRecordToBudget(merged);
      return {
        record: { ...record, ...cordon },
        previous: existing ? { ...parsed, ...cordon } : null,
        entity: {
          partitionKey: 'host',
          rowKey: record.hostId,
          payloadJson: JSON.stringify(record),
          lastSeenAt: now,
          ...cordon,
        },
      };
    };

    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let existing = null;
      try {
        existing = await this.hostsTable.getEntity('host', safeHostId);
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      const next = buildEntity(existing);
      if (!next) return null;
      const { record, entity } = next;
      try {
        if (supportsCas && existing?.etag) {
          await this.hostsTable.updateEntity(entity, 'Replace', { etag: existing.etag });
        } else if (supportsCas && !existing) {
          await this.hostsTable.createEntity(entity);
        } else {
          await this.hostsTable.upsertEntity(entity, 'Replace');
        }
        onCommitted?.(next.previous);
        return record;
      } catch (error) {
        const isConflict = existing
          ? (error?.statusCode === 412 || error?.code === 'UpdateConditionNotSatisfied' || error?.code === 'PreconditionFailed')
          : (error?.statusCode === 409 || error?.code === 'EntityAlreadyExists');
        if (isConflict && attempt + 1 < maxRetries) continue;
        throw error;
      }
    }
    throw new Error(`Host update concurrency conflict for ${safeHostId}`);
  }

  async getHost(hostId) {
    try {
      const entity = await this.hostsTable.getEntity('host', sanitizeId(hostId));
      return { ...readPersistedHost(JSON.parse(entity.payloadJson)), ...readHostCordon(entity) };
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async setHostCordon(hostId, cordoned, reason, { nowMs = Date.now(), maxRetries = 8, onCommitted } = {}) {
    await this._ensureInit();
    const rowKey = sanitizeId(hostId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        const row = await this.hostsTable.getEntity('host', rowKey);
        const state = nextHostCordon(row, cordoned, reason, nowMs);
        if (row.cordoned === state.cordoned && row.cordonedAt === state.cordonedAt
          && row.cordonedReason === state.cordonedReason) return state;
        if (!row.etag || row.etag === '*') throw new Error('Host cordon requires a storage ETag.');
        await this.hostsTable.updateEntity({ partitionKey: 'host', rowKey, ...state }, 'Merge', { etag: row.etag });
        onCommitted?.(row.cordoned === true);
        return state;
      } catch (error) {
        if (error.statusCode === 404) return null;
        if (error.statusCode !== 412 || attempt + 1 >= maxRetries) throw error;
      }
    }
    throw new Error(`Host cordon concurrency conflict for ${rowKey}`);
  }

  async listHosts({ readOnly = false } = {}) {
    if (!readOnly) await this._ensureInit();
    const out = [];
    for await (const entity of this.hostsTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'host'" },
    })) {
      try {
        out.push({ ...readPersistedHost(JSON.parse(entity.payloadJson)), ...readHostCordon(entity) });
      } catch (error) {
        if (readOnly) throw error;
      }
    }
    return out;
  }

  async deleteHost(hostId) {
    await this._ensureInit();
    try {
      await this.hostsTable.deleteEntity('host', sanitizeId(hostId));
      return true;
    } catch {
      return false;
    }
  }

  async putQueueOutbox(sessionId, outboxId, payload) {
    await this._ensureInit();
    const record = { ...payload, sessionId, outboxId };
    const raw = JSON.stringify(record);
    const packed = packMessagePayloadForTable(raw);
    const entity = {
      partitionKey: `queueOutbox:${sanitizeId(sessionId)}`, rowKey: sanitizeId(outboxId),
      createdAt: record.createdAt, ...packed.fields,
    };
    if (packed.mode === 'blob') {
      // Separate upload keys prevent a losing immutable insert from overwriting the winner's payload.
      entity.payloadBlobKey = `queue-outbox/${sanitizeId(sessionId)}/${sanitizeId(outboxId)}/${crypto.randomUUID()}.json`;
      await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).uploadData(Buffer.from(raw, 'utf8'), {
        abortSignal: roomSweepSignal(),
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
    }
    try {
      await this.messagesTable.createEntity(entity);
      return record;
    } catch (error) {
      // A transport failure may be an accepted insert; retain its blob until recovery can inspect the row.
      if (error.statusCode !== 409) throw error;
      if (entity.payloadBlobKey) {
        await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists({ abortSignal: roomSweepSignal() });
      }
      return this.getQueueOutbox(sessionId, outboxId);
    }
  }

  async getQueueOutbox(sessionId, outboxId) {
    await this._ensureInit();
    let entity;
    try {
      entity = await this.messagesTable.getEntity(`queueOutbox:${sanitizeId(sessionId)}`, sanitizeId(outboxId));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
    const packed = unpackMessagePayloadFromTable(entity);
    const raw = packed.mode === 'blob'
      ? (await this._downloadJsonBlob(packed.blobKey)).toString('utf8')
      : packed.json;
    return JSON.parse(raw);
  }

  async listQueueOutboxes(sessionId) {
    await this._ensureInit();
    const out = [];
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: {
        filter: `PartitionKey eq 'queueOutbox:${escapeOdata(sanitizeId(sessionId))}'`,
        select: ['rowKey', 'createdAt'],
      },
    })) out.push({ outboxId: entity.rowKey, createdAt: entity.createdAt });
    return out;
  }

  async listAllQueueOutboxes({ limit = 500 } = {}) {
    await this._ensureInit();
    const out = [];
    const max = Math.max(1, Math.min(1000, Math.floor(Number(limit) || 500)));
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: {
        filter: "PartitionKey ge 'queueOutbox:' and PartitionKey lt 'queueOutbox;'",
        select: ['partitionKey', 'rowKey', 'createdAt'],
      },
    })) {
      const pk = String(entity.partitionKey || '');
      if (!pk.startsWith('queueOutbox:')) continue;
      out.push({
        sessionId: pk.slice('queueOutbox:'.length),
        outboxId: entity.rowKey,
        createdAt: entity.createdAt,
      });
      if (out.length >= max) break;
    }
    return out;
  }

  async deleteQueueOutbox(sessionId, outboxId) {
    await this._ensureInit();
    const pk = `queueOutbox:${sanitizeId(sessionId)}`;
    const rk = sanitizeId(outboxId);
    let entity;
    try {
      entity = await this.messagesTable.getEntity(pk, rk);
    } catch (error) {
      if (error.statusCode === 404) return;
      throw error;
    }
    // Delete Blob first: an interrupted delete remains discoverable through its Table row.
    if (entity.payloadBlobKey) {
      await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists({ abortSignal: roomSweepSignal() });
    }
    try {
      await this.messagesTable.deleteEntity(pk, rk);
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
  }

  async cleanupQueueOutboxBlobs(sessionId, before) {
    await this._ensureInit();
    const prefix = sessionId ? `queue-outbox/${sanitizeId(sessionId)}/` : 'queue-outbox/';
    for await (const blob of this.blobContainer.listBlobsFlat({ prefix })) {
      if (!(Date.parse(blob.properties?.lastModified) < before)) continue;
      const [, sid, outboxId] = blob.name.split('/');
      if (!sid || !outboxId) continue;
      const session = await this.getSession(sid);
      if (session?.queueDispatch?.outboxId === outboxId
        || session?.queueDispatch?.inputOutboxId === outboxId
        || session?.queueOutbox?.some((ref) => ref.outboxId === outboxId)) continue;
      let entity;
      try {
        entity = await this.messagesTable.getEntity(`queueOutbox:${sid}`, outboxId);
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      if (entity?.payloadBlobKey !== blob.name) {
        await this.blobContainer.getBlockBlobClient(blob.name).deleteIfExists();
      }
    }
  }

  async _readPendingTurnEntity(entity) {
    if (!entity || entity.ackedAt || !(Date.parse(entity.expiresAt) > Date.now())) return null;
    const packed = unpackMessagePayloadFromTable(entity);
    let json = packed.json;
    if (packed.mode === 'blob' && packed.blobKey) {
      json = (await this._downloadJsonBlob(packed.blobKey)).toString('utf8');
    }
    if (!json) return null;
    const record = JSON.parse(json);
    return Date.parse(record.expiresAt) > Date.now() ? record : null;
  }

  async enqueuePendingTurn(hostId, turnId, envelope, {
    ttlMs = 15 * 60 * 1000, dispatchLeaseUntil = 0, dispatchLeaseSeq = 0, dispatchLeaseToken = '', reportAcknowledged = false,
  } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId || (envelope && envelope.turnId));
    if (!safeHostId || !safeTurnId || !envelope || typeof envelope !== 'object') return null;
    envelope = await require('./authRouting').prepareHostEnvelope(this, safeHostId, envelope);
    const now = Date.now();
    const boundedTtl = Math.max(30 * 1000, Math.min(7 * 86400000, Number(ttlMs) || 15 * 60 * 1000));
    const fence = {
      dispatchLeaseUntil: Number(dispatchLeaseUntil) || 0,
      dispatchLeaseSeq: Number(dispatchLeaseSeq) || 0,
      dispatchLeaseToken: String(dispatchLeaseToken || ''),
    };
    const fenced = hasPendingLeaseFence(fence);
    const record = {
      hostId: safeHostId,
      turnId: safeTurnId,
      sessionId: sanitizeId(envelope.sessionId || ''),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + boundedTtl).toISOString(),
      ...(fence.dispatchLeaseUntil > 0 ? { dispatchLeaseUntil: fence.dispatchLeaseUntil } : {}),
      ...(fence.dispatchLeaseSeq > 0 ? { dispatchLeaseSeq: fence.dispatchLeaseSeq } : {}),
      ...(fence.dispatchLeaseToken ? { dispatchLeaseToken: fence.dispatchLeaseToken } : {}),
      envelope,
    };
    const rawJson = JSON.stringify(record);
    const packed = packMessagePayloadForTable(rawJson);
    const entity = {
      partitionKey: `pendingTurn:${safeHostId}`,
      rowKey: safeTurnId,
      sessionId: record.sessionId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ...(fence.dispatchLeaseUntil > 0 ? { dispatchLeaseUntil: fence.dispatchLeaseUntil } : {}),
      ...(fence.dispatchLeaseSeq > 0 ? { dispatchLeaseSeq: fence.dispatchLeaseSeq } : {}),
      ...(fence.dispatchLeaseToken ? { dispatchLeaseToken: fence.dispatchLeaseToken } : {}),
      ...packed.fields,
    };
    if (packed.mode === 'blob') {
      const suffix = fenced ? `-${fence.dispatchLeaseSeq || fence.dispatchLeaseUntil}-${crypto.randomUUID()}` : '';
      const blobKey = `pending-turns/${safeHostId}/${safeTurnId}${suffix}.json`;
      const blockBlob = this.blobContainer.getBlockBlobClient(blobKey);
      const buf = Buffer.from(rawJson, 'utf8');
      await blockBlob.uploadData(buf, {
        abortSignal: roomSweepSignal(),
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
      entity.payloadBlobKey = blobKey;
    }
    if (!fenced) {
      await this.messagesTable.upsertEntity(entity, 'Replace');
      return record;
    }
    const leaseExpired = () => fence.dispatchLeaseUntil > 0 && Date.now() >= fence.dispatchLeaseUntil;
    let matchedLease = false;
    for (let attempt = 0; attempt < 8 && !leaseExpired(); attempt++) {
      let existing;
      try {
        existing = await this.messagesTable.getEntity(entity.partitionKey, entity.rowKey);
      } catch (error) {
        if (error.statusCode !== 404) throw error;
      }
      if (leaseExpired()) break;
      if (existing) {
        if (existing.ackedAt && !canReclaimUnsentTurn(existing, fence)) break;
        const cmp = pendingLeaseCompare(existing, fence);
        if (cmp > 0) break;
        if (cmp === 0 && Date.parse(existing.expiresAt) > Date.now()) {
          matchedLease = true;
          break;
        }
      }
      try {
        if (existing) await this.messagesTable.updateEntity(entity, 'Replace', { etag: existing.etag });
        else await this.messagesTable.createEntity(entity);
        return record;
      } catch (error) {
        if ([409, 412, 404].includes(error.statusCode)) continue;
        let current = null;
        let readOk = false;
        try {
          current = await this.messagesTable.getEntity(entity.partitionKey, entity.rowKey);
          readOk = true;
        } catch (readErr) {
          if (readErr.statusCode === 404) readOk = true;
        }
        if (readOk && entity.payloadBlobKey && current?.payloadBlobKey !== entity.payloadBlobKey) {
          await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey)
            .deleteIfExists({ abortSignal: roomSweepSignal() }).catch(() => {});
        }
        if (current && pendingLeaseCompare(current, fence) === 0) {
          if (current.ackedAt) return reportAcknowledged && !current.retiredUnsent ? { acknowledged: true } : null;
          const committed = await this._readPendingTurnEntity(current);
          if (committed) return committed;
        }
        throw error;
      }
    }
    let latestEntity = null;
    let latestReadOk = false;
    try {
      latestEntity = await this.messagesTable.getEntity(entity.partitionKey, entity.rowKey);
      latestReadOk = true;
    } catch (readErr) {
      if (readErr.statusCode === 404) latestReadOk = true;
    }
    if (entity.payloadBlobKey && latestReadOk && latestEntity?.payloadBlobKey !== entity.payloadBlobKey) {
      await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey)
        .deleteIfExists({ abortSignal: roomSweepSignal() }).catch(() => {});
    }
    const latestFence = pendingLeaseCompare(latestEntity, fence);
    if (latestEntity?.ackedAt) {
      return reportAcknowledged && latestFence === 0 && !latestEntity.retiredUnsent ? { acknowledged: true } : null;
    }
    if (leaseExpired() || latestFence > 0) return null;
    if (matchedLease && latestFence === 0) {
      const committed = await this._readPendingTurnEntity(latestEntity);
      if (committed) return committed;
    }
    throw new Error('Concurrent pending turn update conflict exceeded retries.');
  }

  async _listPendingTurnRefs(filter, cap, now, deadlineMs) {
    if (Date.now() >= deadlineMs) return [];
    const out = [];
    const controller = new AbortController();
    const { signal } = controller;
    const stopped = () => signal.aborted || Date.now() >= deadlineMs;
    const scan = async () => {
      await this._ensureInit();
      if (stopped()) return;
      // The queue row is committed after its payload, so the count needs neither Blob reads nor cleanup.
      for await (const entity of this.messagesTable.listEntities({
        queryOptions: { filter, select: ['RowKey', 'createdAt', 'expiresAt', 'ackedAt'] },
        abortSignal: signal,
      })) {
        if (stopped()) break;
        if (entity.ackedAt || !(Date.parse(entity.expiresAt) > now)) continue;
        out.push({ turnId: entity.rowKey, createdAt: entity.createdAt });
        if (out.length >= cap) break;
      }
    };
    let timer;
    try {
      const read = scan().catch((error) => { if (!stopped()) throw error; });
      if (Number.isFinite(deadlineMs)) {
        await Promise.race([read, new Promise((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve(); }, Math.max(0, deadlineMs - Date.now()));
        })]);
      } else {
        await read;
      }
    } finally {
      clearTimeout(timer);
    }
    return out;
  }

  async listPendingTurns(hostId, { limit = 20, now = Date.now(), sessionId = '', metadataOnly = false, deadlineMs = Infinity } = {}) {
    const safeHostId = sanitizeId(hostId);
    if (!safeHostId) return [];
    const pk = `pendingTurn:${safeHostId}`;
    const filter = `PartitionKey eq '${pk}'${sessionId ? ` and sessionId eq '${escapeOdata(sanitizeId(sessionId))}'` : ''}`;
    const cap = Math.max(1, Math.min(50, Number(limit) || 20));
    if (metadataOnly) return this._listPendingTurnRefs(filter, cap, now, deadlineMs);
    await this._ensureInit();
    const candidates = [];
    const expiredRows = [];
    for await (const entity of this.messagesTable.listEntities({ queryOptions: { filter } })) {
      const exp = Date.parse(entity.expiresAt || '');
      if (Number.isFinite(exp) && exp <= now) { expiredRows.push({ rowKey: entity.rowKey, etag: entity.etag }); continue; }
      if (!entity.ackedAt) candidates.push(entity);
    }
    const out = (await mapWithConcurrency(candidates, WORK_ORDER_BLOB_READ_CONCURRENCY, async (entity) => {
      try {
        const unpacked = unpackMessagePayloadFromTable(entity);
        const raw = (unpacked.mode === 'blob' && unpacked.blobKey)
          ? (await this._downloadJsonBlob(unpacked.blobKey)).toString('utf8') : unpacked.json;
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const recExp = Date.parse(parsed.expiresAt || '');
        if (Number.isFinite(recExp) && recExp <= now) { expiredRows.push({ rowKey: entity.rowKey, etag: entity.etag }); return null; }
        return parsed;
      } catch { return null; }
    })).filter(Boolean);
    for (const { rowKey, etag } of expiredRows) {
      // Don't delete a new fenced reservation that replaced the expired list result.
      await this.messagesTable.deleteEntity(pk, rowKey, { etag }).catch((error) => {
        if (![404, 412].includes(error.statusCode)) console.warn('[pending-turns] Expired row cleanup deferred.', error.statusCode || error.name);
      });
    }
    out.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return out.slice(0, cap);
  }

  async getPendingTurn(hostId, turnId) {
    await this._ensureInit();
    let entity;
    try {
      entity = await this.messagesTable.getEntity(`pendingTurn:${sanitizeId(hostId)}`, sanitizeId(turnId));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
    return this._readPendingTurnEntity(entity);
  }

  async ackPendingTurn(hostId, turnId, { expectedDigest, retireUnsent = false } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(hostId);
    const safeTurnId = sanitizeId(turnId);
    if (!safeHostId || !safeTurnId) return false;
    const pk = `pendingTurn:${safeHostId}`;
    for (let attempt = 0; attempt < 8; attempt++) {
      let existing;
      try {
        existing = await this.messagesTable.getEntity(pk, safeTurnId);
      } catch (error) {
        if (error.statusCode === 404) return false;
        throw error;
      }
      if (existing.ackedAt) return false;
      if (expectedDigest) {
        const pending = await this._readPendingTurnEntity(existing);
        if (!pending || pendingTurnDigest(pending) !== expectedDigest) return false;
        if (!existing.etag) throw new Error('Missing ETag on pending turn acknowledgement.');
      }
      if (hasPendingLeaseFence(existing)) {
        const tombstone = {
          partitionKey: pk,
          rowKey: safeTurnId,
          sessionId: '',
          createdAt: existing.createdAt || new Date().toISOString(),
          expiresAt: existing.expiresAt || new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          ...(Number(existing.dispatchLeaseUntil || 0) > 0 ? { dispatchLeaseUntil: Number(existing.dispatchLeaseUntil) } : {}),
          ...(Number(existing.dispatchLeaseSeq || 0) > 0 ? { dispatchLeaseSeq: Number(existing.dispatchLeaseSeq) } : {}),
          ...(existing.dispatchLeaseToken ? { dispatchLeaseToken: String(existing.dispatchLeaseToken) } : {}),
          ...(retireUnsent && expectedDigest ? { retiredUnsent: true } : {}),
          ackedAt: new Date().toISOString(),
        };
        try {
          await this.messagesTable.updateEntity(tombstone, 'Replace', { etag: existing.etag });
          if (existing.payloadBlobKey) {
            await this.blobContainer.getBlockBlobClient(existing.payloadBlobKey)
              .deleteIfExists({ abortSignal: roomSweepSignal() }).catch(() => {});
          }
          return true;
        } catch (error) {
          if (error.statusCode === 404) return false;
          if (error.statusCode === 412) continue;
          throw error;
        }
      }
      try {
        await this.messagesTable.deleteEntity(pk, safeTurnId, expectedDigest ? { etag: existing.etag } : undefined);
        return true;
      } catch (error) {
        if (error.statusCode === 404 || (expectedDigest && error.statusCode === 412)) return false;
        throw error;
      }
    }
    throw new Error('Concurrent pending turn ack conflict exceeded retries.');
  }

  async deletePendingTurnsForSession(hostId, sessionId, { beforeRunnerEpoch } = {}) {
    await this._ensureInit();
    const safeHostId = sanitizeId(hostId);
    const safeSessionId = sanitizeId(sessionId);
    if (!safeHostId || !safeSessionId) return 0;
    const pk = `pendingTurn:${safeHostId}`;
    let removed = 0;
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${pk}'` },
    })) {
      if (String(entity.sessionId || '') !== safeSessionId) continue;
      if (beforeRunnerEpoch) {
        if (!precedesRunnerEpoch(await this._readPendingTurnEntity(entity), beforeRunnerEpoch)) continue;
        if (!entity.etag) throw new Error('Missing ETag on old-runner pending turn.');
      }
      try {
        await this.messagesTable.deleteEntity(pk, entity.rowKey, { etag: entity.etag });
        removed += 1;
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 412) continue;
        if (beforeRunnerEpoch) throw error;
        // Verifier and work-order cancellation must continue even when a pending row cannot be deleted.
        console.warn('[pending-turns] Session cleanup deferred.', safeSessionId, entity.rowKey, error.statusCode || error.name);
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
    await this._ensureInit();
    const id = sanitizeId(sessionId) || `s_${crypto.randomBytes(8).toString('hex')}`;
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
    const entity = {
      partitionKey: 'session',
      rowKey: id,
      memberId,
      hostId,
      updatedAt: now,
      ...packSessionPayloadForTable(session),
    };
    if (ifNotExists) {
      try {
        await this.sessionsTable.createEntity(entity);
      } catch (error) {
        if (error.statusCode !== 409) throw error;
        const existing = await this.getSession(id);
        if (!existing) throw error;
        return existing;
      }
    } else await this.sessionsTable.upsertEntity(entity, 'Replace');
    return session;
  }

  async getSession(sessionId, { readOnly = false, abortSignal } = {}) {
    if (!readOnly) await this._ensureInit();
    try {
      const entity = await this.sessionsTable.getEntity('session', sanitizeId(sessionId), { abortSignal });
      return JSON.parse(unpackMessagePayloadFromTable(entity).json);
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async listSessionsForMember(memberId, includeAll = false, { sweepAfterId, limit, abortSignal } = {}) {
    await this._ensureInit();
    const sessionsOnly = `PartitionKey eq 'session' and RowKey lt '${githubOperations.statusRowPrefix}'`;
    const filter = includeAll
      ? sessionsOnly
      : `${sessionsOnly} and memberId eq '${escapeOdata(memberId)}'`;
    const out = [];
    const paged = sweepAfterId !== undefined;
    const rows = paged ? sweepTableRows(this.sessionsTable, filter, sweepAfterId, limit, abortSignal)
      : this.sessionsTable.listEntities({ queryOptions: { filter }, abortSignal });
    for await (const entity of rows) {
      try {
        out.push(JSON.parse(unpackMessagePayloadFromTable(entity).json));
      } catch {
        // skip
      }
      if (paged && out.length === limit) break;
    }
    return paged ? out : out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async mutateSession(sessionId, mutator, { maxRetries = 8, retryBaseDelayMs = 15, preserveUpdatedAt = false, githubStatusLease, hubMemory = false } = {}) {
    await this._ensureInit();
    const id = sanitizeId(sessionId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let entity;
      try {
        entity = await this.sessionsTable.getEntity('session', id);
      } catch (error) {
        if (error.statusCode === 404) return { session: null, result: null };
        throw error;
      }
      const existing = JSON.parse(unpackMessagePayloadFromTable(entity).json);
      const memoryTurns = entity.hubMemorypayloadJson !== undefined ? JSON.parse(unpackMessagePayloadFromTable(
        Object.fromEntries(Object.entries(entity).filter(([key]) => key.startsWith('hubMemory'))
          .map(([key, value]) => [key.slice('hubMemory'.length), value])),
      ).json) : {};
      const outcome = await mutator(JSON.parse(JSON.stringify(existing)), hubMemory ? memoryTurns : undefined);
      if (!outcome || outcome.abort) {
        return { session: existing, result: outcome ? outcome.result : null };
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const updated = { ...existing, ...patch, updatedAt: preserveUpdatedAt ? existing.updatedAt : new Date().toISOString() };
      const nextMemory = outcome.memoryTurns || entity.hubMemorypayloadJson !== undefined
        ? require('./hubMemory').pruneMemoryTurns(outcome.memoryTurns || memoryTurns, updated) : {};
      const privateWrite = Object.keys(nextMemory).length
        ? Object.fromEntries(Object.entries(packSessionPayloadForTable(nextMemory)).map(([key, value]) => [`hubMemory${key}`, value]))
        : {};
      const sessionWrite = {
        partitionKey: 'session',
        rowKey: updated.sessionId,
        memberId: updated.memberId,
        hostId: updated.hostId,
        updatedAt: updated.updatedAt,
        ...packSessionPayloadForTable(updated),
        ...privateWrite,
      };
      try {
        if (githubStatusLease) {
          const guard = await githubOperations.guardGithubStatusBatch(this, githubStatusLease);
          if (!guard) return { session: existing, result: null };
          await this.sessionsTable.submitTransaction([guard, ['update', sessionWrite, 'Replace', { etag: entity.etag }]]);
        } else {
          await this.sessionsTable.updateEntity(sessionWrite, 'Replace', { etag: entity.etag });
        }
        return { session: updated, result: outcome.result !== undefined ? outcome.result : null };
      } catch (err) {
        if (err && (err.statusCode === 412 || /PreconditionFailed|UpdateConditionNotSatisfied/i.test(String(err.message || '')))) {
          if (attempt + 1 < maxRetries && retryBaseDelayMs > 0) {
            const delayMs = Math.min(120, retryBaseDelayMs * (attempt + 1)) + Math.floor(Math.random() * retryBaseDelayMs);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
          continue;
        }
        throw err;
      }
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
    await this._ensureInit();
    const id = sanitizeId(sessionId);
    if (!id) return false;
    try {
      await this.sessionsTable.deleteEntity('session', id);
    } catch {
      return false;
    }
    const filter = `PartitionKey eq '${escapeOdata(id)}'`;
    const deletions = [];
    for await (const entity of this.messagesTable.listEntities({
      queryOptions: { filter, select: ['partitionKey', 'rowKey'] },
    })) {
      deletions.push(this.messagesTable.deleteEntity(entity.partitionKey, entity.rowKey).catch(() => {}));
    }
    if (deletions.length > 0) {
      await Promise.all(deletions);
    }
    const woPk = `wo_${id}`;
    const woDeletions = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${escapeOdata(woPk)}'`, select: ['partitionKey', 'rowKey'] },
    })) {
      woDeletions.push(this.sessionsTable.deleteEntity(entity.partitionKey, entity.rowKey).catch(() => {}));
    }
    if (woDeletions.length > 0) {
      await Promise.all(woDeletions);
    }
    for (const { outboxId } of await this.listQueueOutboxes(id)) await this.deleteQueueOutbox(id, outboxId);
    this._bumpLedgerRevision();
    return true;
  }

  _downloadJsonBlob(blobKey, signal) {
    const abortSignal = roomSweepSignal(signal);
    abortSignal?.throwIfAborted();
    return this.blobContainer.getBlockBlobClient(blobKey).downloadToBuffer(0, undefined, { abortSignal });
  }

  async _packWorkOrderPayload(record) {
    const raw = JSON.stringify(record);
    const packed = packMessagePayloadForTable(raw);
    if (packed.mode !== 'blob') return packed.fields;
    const blobKey = `work-orders/${record.roomId}/${record.workOrderId}/${crypto.randomBytes(16).toString('hex')}.json`;
    await this.blobContainer.getBlockBlobClient(blobKey).uploadData(Buffer.from(raw, 'utf8'), {
      abortSignal: roomSweepSignal(),
      blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
    });
    const listSummaryJson = serializeWorkOrderListSummary(record);
    return {
      ...packed.fields,
      payloadBlobKey: blobKey,
      ...(listSummaryJson ? { listSummaryJson } : {}),
    };
  }

  async _readWorkOrderPayload(entity, { projection = 'full', allowBlobRead = true, abortSignal } = {}) {
    abortSignal?.throwIfAborted();
    if (projection === 'summary' && typeof entity.listSummaryJson === 'string' && entity.listSummaryJson) {
      try {
        const summary = JSON.parse(entity.listSummaryJson);
        if (!allowBlobRead || summary.inboxPrIdentityVersion === WORK_ORDER_INBOX_PR_IDENTITY_VERSION) return summary;
      } catch {}
    }
    const unpacked = unpackMessagePayloadFromTable(entity);
    if (unpacked.mode === 'blob' && !allowBlobRead) return null;
    const raw = unpacked.mode === 'blob'
      ? (await this._downloadJsonBlob(unpacked.blobKey, abortSignal)).toString('utf8')
      : unpacked.json;
    const parsed = JSON.parse(raw);
    return (projection === 'summary' && unpacked.mode === 'blob') ? buildWorkOrderListSummary(parsed) : parsed;
  }

  async _commitExecutor(roomId, lease, orderAction, previous) {
    const address = dispatchAddress(roomId, lease.key, lease.leaseId);
    try {
      const row = await this.sessionsTable.getEntity(address.partitionKey, address.rowKey);
      const record = JSON.parse(row.payloadJson);
      if (!currentExecutor(record, orderAction[1].rowKey, lease)) return false;
      if (!row.etag || row.etag === '*') throw new Error('An executor claim requires a storage ETag.');
      // Takeover and publication compete on this exact ETag. A loser cannot leave an order or append behind.
      const payloadJson = JSON.stringify({ ...record, committed: !lease.temporary && !lease.release });
      await writeOrder(this.sessionsTable, orderAction, previous,
        ['update', { ...address, payloadJson }, 'Replace', { etag: row.etag }]);
      return true;
    } catch (error) {
      if (error.statusCode === 404) return false;
      throw error;
    }
  }

  async createWorkOrder(roomId, workOrder, { ifAbsent = false, executor } = {}) {
    await this._ensureInit();
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrder && workOrder.workOrderId) || `wo_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = fitWorkOrderRecordToBudget({
      ...workOrder,
      workOrderId: wid,
      roomId: rid,
      createdAt: (workOrder && workOrder.createdAt) || now,
      updatedAt: now,
    });
    const entity = {
      partitionKey: `wo_${rid}`,
      rowKey: wid,
      roomId: rid,
      updatedAt: now,
      ...workOrderClaimFields(record),
      ...await this._packWorkOrderPayload(record),
    };
    const discard = async () => {
      if (entity.payloadBlobKey) await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists();
      return null;
    };
    try {
      if (executor) {
        if (!await this._commitExecutor(rid, executor, ['create', entity])) return discard();
      } else await writeOrder(this.sessionsTable, ['create', entity]);
    } catch (error) {
      if (error.statusCode !== 409 && !(executor && error.statusCode === 412)) throw error;
      if (executor || ifAbsent) return discard();
      // An unconditional upsert could erase a concurrent checkpoint reservation.
      let writing = false;
      try {
        const prior = await this.sessionsTable.getEntity(entity.partitionKey, wid);
        if (!prior.etag || prior.etag === '*') throw new Error('Work order replacement requires a storage ETag.');
        if (prior.checkpointSessionId) await invalidateWakeCheckpoint(this, prior);
        writing = true;
        await writeOrder(this.sessionsTable, ['update', entity, 'Replace', { etag: prior.etag }], prior);
      } catch (conflict) {
        if (!writing || [404, 412].includes(conflict.statusCode)) await discard();
        throw conflict;
      }
    }
    this._bumpLedgerRevision();
    return record;
  }

  async getWorkOrder(roomId, workOrderId, { readOnly = false, abortSignal } = {}) {
    if (!readOnly) await this._ensureInit();
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    try {
      const entity = await this.sessionsTable.getEntity(`wo_${rid}`, wid, { abortSignal });
      return await this._readWorkOrderPayload(entity, { abortSignal });
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async listQueuedClaimRefs(hostId, limit, { abortSignal = roomSweepSignal() } = {}) {
    await this._ensureInit();
    const host = escapeOdata(hostId);
    const filter = `PartitionKey ge 'wo_' and PartitionKey lt 'wo\`' and (${CLAIM_HOST_FIELDS.map((field) => `${field} eq '${host}'`).join(' or ')})`;
    const pages = this.sessionsTable.listEntities({
      queryOptions: { filter, select: ['rowKey', 'roomId', 'claimMemberId'] },
      abortSignal,
    }).byPage({ maxPageSize: limit });
    const out = [];
    for await (const page of pages) {
      abortSignal?.throwIfAborted();
      for (const row of page) out.push({ roomId: row.roomId, workOrderId: row.rowKey, memberId: row.claimMemberId });
      if (out.length >= limit) break;
    }
    abortSignal?.throwIfAborted();
    return out.slice(0, limit);
  }

  async listClaimFences({ abortSignal = roomSweepSignal() } = {}) {
    await this._ensureInit();
    // Negating equality retains legacy rows with no projection; a property comparison alone would omit them.
    const filter = "PartitionKey ge 'wo_' and PartitionKey lt 'wo`' and PartitionKey ne 'wo_dispatch' and RowKey ge '-' and not (claimFenceJson eq 'null')";
    const pages = this.sessionsTable.listEntities({ queryOptions: { filter }, abortSignal }).byPage({ maxPageSize: 128 });
    const fences = [];
    for await (const page of pages) {
      abortSignal?.throwIfAborted();
      const current = page.filter((row) => row.roomId);
      const entries = await mapWithConcurrency(current, WORK_ORDER_BLOB_READ_CONCURRENCY, async (row) => (
        row.claimFenceJson !== undefined ? JSON.parse(row.claimFenceJson)
          : claimFence(await this._readWorkOrderPayload(row, { abortSignal }))
      ));
      fences.push(...entries.filter(Boolean));
    }
    abortSignal?.throwIfAborted();
    return fences;
  }

  async listWorkOrders(roomId, limit = 50, {
    includeAll = false, sweepAfterId, abortSignal, projection = 'full', allowBlobRead = true,
  } = {}) {
    await this._ensureInit();
    const rid = sanitizeId(roomId);
    const filter = `PartitionKey eq 'wo_${escapeOdata(rid)}' and RowKey ge '-'`;
    const paged = sweepAfterId !== undefined;
    if (paged) {
      const page = [];
      for await (const entity of sweepTableRows(this.sessionsTable, filter, sweepAfterId, limit, abortSignal)) {
        page.push(entity);
        if (page.length === limit) break;
      }
      const loaded = await Promise.allSettled(page.map((entity) => this._readWorkOrderPayload(entity, { projection, allowBlobRead, abortSignal })));
      return loaded.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      }).filter(Boolean);
    }
    const entities = [];
    for await (const entity of this.sessionsTable.listEntities({ queryOptions: { filter }, abortSignal })) {
      entities.push(entity);
    }
    const out = await mapWithConcurrency(
      entities,
      WORK_ORDER_BLOB_READ_CONCURRENCY,
      (entity) => this._readWorkOrderPayload(entity, { projection, allowBlobRead, abortSignal }),
    );
    return out.filter(Boolean)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, includeAll ? undefined : Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  async getWorkOrderLedgerSources(roomIds) {
    await this._ensureInit();
    this._workOrderLedgerIndex ||= new WorkOrderLedgerIndex(this.sessionsTable, this.blobContainer,
      (rows) => mapWithConcurrency(rows, WORK_ORDER_BLOB_READ_CONCURRENCY,
        (row) => this._readWorkOrderPayload(row, { projection: 'summary' })));
    const index = this._workOrderLedgerIndex;
    this._azureLedgerPages ||= new AzureLedgerPageCache(this.sessionsTable, this.blobContainer);
    const heads = await mapWithConcurrency(roomIds, 8, (id) => index.head(id));
    return {
      revision: heads.map(({ generation, revision }) => [generation, revision]),
      pages: this._azureLedgerPages,
      load: async () => {
        const entries = await mapWithConcurrency(roomIds, 8, (id, i) => index.load(id, heads[i]));
        return entries.every(Boolean) ? entries.map(({ records }) => Array.from(records.values(), ([, order]) => order)) : null;
      },
    };
  }

  async getWorkOrderIssueLink(repo, roomId, workOrderId) {
    await this._ensureInit();
    return issueLinks.getAzureLink(this.sessionsTable, repo, roomId, workOrderId);
  }

  async *listWorkOrderIssueLinks(issue, options) {
    if (!options?.strict) await this._ensureInit();
    yield* issueLinks.listAzureLinks(this.sessionsTable, issue, options);
  }

  async nextIssuePatrolIssue(repo, after, signal) {
    return issueLinks.nextAzurePatrolIssue(this.sessionsTable, repo, after, signal);
  }

  async getIssuePatrolCheckpoint(repo, signal) {
    return issueLinks.getAzurePatrolCheckpoint(this.sessionsTable, repo, signal);
  }

  async saveIssuePatrolCheckpoint(repo, version, cursor) {
    await this._ensureInit();
    return issueLinks.saveAzurePatrolCheckpoint(this.sessionsTable, repo, version, cursor);
  }

  async saveWorkOrderIssueLink(input, authorize) {
    await this._ensureInit();
    return issueLinks.saveAzureLink(this.sessionsTable, input, authorize);
  }

  async getBulkResolveRequest(memberId, key) {
    await this._ensureInit();
    const rowKey = crypto.createHash('sha256').update(JSON.stringify([memberId, key])).digest('hex');
    try {
      const entity = await this.sessionsTable.getEntity('bulk_resolve', rowKey);
      return JSON.parse(entity.payloadJson);
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async reserveBulkResolveRequest(memberId, key, request) {
    await this._ensureInit();
    const rowKey = crypto.createHash('sha256').update(JSON.stringify([memberId, key])).digest('hex');
    try {
      await this.sessionsTable.createEntity({ partitionKey: 'bulk_resolve', rowKey, payloadJson: JSON.stringify(request) });
      return request;
    } catch (error) {
      if (error.statusCode !== 409) throw error;
      return this.getBulkResolveRequest(memberId, key);
    }
  }

  async reserveWorkOrderDispatch(roomId, dispatchKey, candidate, { allowReplace } = {}) {
    await this._ensureInit();
    const { partitionKey, rowKey } = dispatchAddress(roomId, dispatchKey, candidate.leaseId);
    const payloadJson = JSON.stringify(candidate);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.sessionsTable.createEntity({ partitionKey, rowKey, payloadJson });
        return { reserved: true, reservation: structuredClone(candidate) };
      } catch (error) {
        if (error.statusCode !== 409) throw error;
      }
      let entity;
      try {
        entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
      } catch (error) {
        if (error.statusCode === 404) continue;
        throw error;
      }
      const existing = JSON.parse(entity.payloadJson);
      if (typeof allowReplace === 'function' && await allowReplace(structuredClone(existing))) {
        try {
          await this.sessionsTable.updateEntity(
            { partitionKey, rowKey, payloadJson },
            'Replace',
            { etag: entity.etag },
          );
          return { reserved: true, reservation: structuredClone(candidate) };
        } catch (error) {
          if (error.statusCode === 412 || error.statusCode === 404) continue;
          throw error;
        }
      }
      return { reserved: false, reservation: existing };
    }
    try {
      const entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
      return { reserved: false, reservation: JSON.parse(entity.payloadJson) };
    } catch (error) {
      if (error.statusCode === 404) return { reserved: false, reservation: null };
      throw error;
    }
  }

  async releaseWorkOrderDispatch(roomId, dispatchKey, workOrderId, leaseId) {
    await this._ensureInit();
    const { partitionKey, rowKey } = dispatchAddress(roomId, dispatchKey, leaseId);
    let entity;
    try {
      entity = await this.sessionsTable.getEntity(partitionKey, rowKey);
    } catch (error) {
      if (error.statusCode === 404) return false;
      throw error;
    }
    const existing = JSON.parse(entity.payloadJson);
    if (!existing || existing.committed || existing.workOrderId !== workOrderId || existing.leaseId !== leaseId) return false;
    try {
      await this.sessionsTable.deleteEntity(partitionKey, rowKey, { etag: entity.etag });
      return true;
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 412) return false;
      throw error;
    }
  }

  async saveSuperMasterRun(run) {
    await this._ensureInit();
    const runId = sanitizeId(run && run.runId) || `smr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = {
      ...run,
      runId,
      createdAt: (run && run.createdAt) || now,
      updatedAt: now,
    };
    await this.sessionsTable.upsertEntity(serializeSuperMasterRunEntity(record), 'Replace');
    return record;
  }

  async reserveSuperMasterAsk(run, scopes) {
    await this._ensureInit();
    const partitionKey = 'smr';
    const get = async (id) => {
      try {
        return await this.sessionsTable.getEntity(partitionKey, id);
      } catch (error) {
        if (error.statusCode === 404) return null;
        throw error;
      }
    };
    const readRun = (entity) => entity && materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
    const readReplay = async () => readRun(await get(run.runId));
    for (let i = 0; i < SUPER_MASTER_RUN_CAS_ATTEMPTS; i++) {
      const existing = await readReplay();
      if (existing) return { existing };
      const pointers = await Promise.all(scopes.map(({ key }) => get(key)));
      const previous = new Map(await Promise.all([...new Set(pointers.filter(Boolean).map((p) => p.runId))]
        .map(async (id) => [id, readRun(await get(id))])));
      const blocked = scopes.flatMap(({ hostId }, index) => {
        const pointer = pointers[index];
        return pointer && !sourceScopeCanAdvance(previous.get(pointer.runId), hostId, run) ? [pointer.runId] : [];
      });
      if (blocked.length) {
        const concurrentReplay = await readReplay();
        return concurrentReplay ? { existing: concurrentReplay } : { blocked: [...new Set(blocked)] };
      }
      const record = { ...run, updatedAt: new Date().toISOString() };
      const actions = scopes.map(({ key }, index) => {
        const pointer = pointers[index];
        if (pointer && (!pointer.etag || pointer.etag === '*')) throw new Error('Ask scope requires a storage ETag.');
        const entity = { partitionKey, rowKey: key, runId: run.runId };
        return pointer ? ['update', entity, 'Replace', { etag: pointer.etag }] : ['create', entity];
      });
      actions.push(['create', serializeSuperMasterRunEntity(record)]);
      try {
        await this.sessionsTable.submitTransaction(actions);
        return { created: record };
      } catch (error) {
        if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
      }
    }
    throw new Error('Concurrent ask scope reservation exceeded retries.');
  }

  async getSuperMasterRun(runId, { readOnly = false } = {}) {
    if (!readOnly) await this._ensureInit();
    const id = sanitizeId(runId);
    if (!id) return null;
    try {
      const entity = await this.sessionsTable.getEntity('smr', id);
      return materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
    } catch (error) {
      if (readOnly && error.statusCode !== 404) throw error;
      return null;
    }
  }

  async mutateSuperMasterRun(runId, mutator, { maxRetries = SUPER_MASTER_RUN_CAS_ATTEMPTS } = {}) {
    await this._ensureInit();
    const id = sanitizeId(runId);
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let entity;
      try {
        entity = await this.sessionsTable.getEntity('smr', id);
      } catch (error) {
        if (error.statusCode === 404) return null;
        throw error;
      }
      const existing = materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
      const next = await mutator(JSON.parse(JSON.stringify(existing)));
      if (!next) return existing;
      if (!entity.etag || entity.etag === '*') throw new Error('Super Master run mutation requires a storage ETag.');
      const record = { ...next, runId: id, updatedAt: new Date().toISOString() };
      const replacement = serializeSuperMasterRunEntity(record);
      try {
        await this.sessionsTable.updateEntity(replacement, 'Replace', { etag: entity.etag });
        if (Array.isArray(record.results) && record.results.some((r) => r.pendingReply?.promote || r.pendingAnswerDelivery)) {
          const committed = await this.sessionsTable.getEntity('smr', id);
          return materializeAskReplies(JSON.parse(committed.payloadJson), committed.timestamp);
        }
        return record;
      } catch (error) {
        if (error.statusCode === 412) continue;
        throw error;
      }
    }
    throw new Error('Concurrent Super Master run update conflict exceeded retries.');
  }

  async listSuperMasterRuns(sessionId = '', limit = 30) {
    await this._ensureInit();
    const sid = sanitizeId(sessionId);
    const out = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'smr'" },
    })) {
      if (entity.rowKey?.startsWith('scope_')) continue;
      try {
        const parsed = materializeAskReplies(JSON.parse(entity.payloadJson), entity.timestamp);
        if (sid && parsed.superMasterSessionId !== sid) continue;
        out.push(parsed);
      } catch {
        // skip malformed
      }
    }
    return out
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  async getSuperMasterPolicy(memberId) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    try {
      const entity = await this.sessionsTable.getEntity('smp', mid);
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async listSuperMasterMemory(memberId) {
    return this._listMemoryRows(memberId, 'item');
  }

  async listHubMemoryProposals(memberId) {
    return this._listMemoryRows(memberId, 'proposal');
  }

  async _listMemoryRows(memberId, prefix) {
    await this._ensureInit();
    const partition = superMasterMemoryPartition(memberId);
    const items = [];
    for await (const entity of this.sessionsTable.listEntities({
      queryOptions: { filter: `PartitionKey eq '${partition}' and RowKey ge '${prefix}:' and RowKey lt '${prefix};'` },
    })) {
      if (entity.rowKey.startsWith(`${prefix}:`)) {
        const record = this._parseMemoryRow(entity, prefix);
        if (record) items.push(record);
      }
    }

    return items;
  }

  _parseMemoryRow(entity, prefix = 'item') {
    try {
      const entry = JSON.parse(entity.payloadJson);
      if (entry && `${prefix}:${entry.id}` === entity.rowKey) return entry;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    console.warn('[hub-memory] Malformed memory row excluded.');
    return null;
  }

  async getHubMemory(memberId, memoryId) {
    await this._ensureInit();
    try {
      return this._parseMemoryRow(await this.sessionsTable.getEntity(superMasterMemoryPartition(memberId), `item:${memoryId}`));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  listProjects(memberId, options) { return projects.listAzureProjects(this, memberId, options); }
  getProject(memberId, projectId, options) { return projects.getAzureProject(this, memberId, projectId, options); }
  saveProject(memberId, project, options) { return projects.saveAzureProject(this, memberId, project, options); }
  deleteProject(memberId, projectId, options) { return projects.deleteAzureProject(this, memberId, projectId, options); }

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
    await this._ensureInit();
    const partitionKey = superMasterMemoryPartition(memberId);
    const get = async (rowKey) => {
      try { return await this.sessionsTable.getEntity(partitionKey, rowKey); }
      catch (error) {
        if (error.statusCode === 404) return null;
        throw error;
      }
    };
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const guard = await get('guard');
      const receipt = runId ? await get(`dream_run:${runId}`) : null;
      const next = await mutator(await this.listSuperMasterMemory(memberId),
        proposals ? await this.listHubMemoryProposals(memberId) : [], receipt ? JSON.parse(receipt.payloadJson) : null);
      const action = (prefix, item, method = 'upsert') => {
        const entity = { partitionKey, rowKey: `${prefix}:${item.id}`, payloadJson: JSON.stringify(item) };
        return method === 'create' ? ['create', entity] : ['upsert', entity, 'Replace'];
      };
      const writes = [
        ...(next.items || []).map((item) => action('item', item)),
        ...(next.proposals || []).map((item) => action('proposal', item)),
        ...(next.receipt ? [action('dream_run', { ...next.receipt, id: runId }, 'create')] : []),
      ];
      if (!writes.length) return next.result;
      const guardEntity = { partitionKey, rowKey: 'guard', revision: crypto.randomUUID() };
      const actions = [
        guard ? ['update', guardEntity, 'Replace', { etag: guard.etag }] : ['create', guardEntity],
        ...writes,
      ];
      try {
        // The partition guard serializes creates, edits and reactivation across Function instances.
        const response = await this.sessionsTable.submitTransaction(actions);
        const failure = response.subResponses.find(({ status }) => status < 200 || status >= 300);
        if (failure || response.subResponses.length !== actions.length) {
          throw Object.assign(new Error('Memory transaction did not confirm every write.'), { statusCode: failure?.status });
        }
        return next.result;
      } catch (error) {
        if (error.statusCode !== 409 && error.statusCode !== 412) throw error;
      }
    }
    throw new Error('Concurrent memory update conflict exceeded retries.');
  }

  async saveSuperMasterPolicy(memberId, policy) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const now = new Date().toISOString();
    const record = {
      ...(policy && typeof policy === 'object' ? policy : {}),
      memberId: mid,
      updatedAt: (policy && policy.updatedAt) || now,
    };
    await this.sessionsTable.upsertEntity({
      partitionKey: 'smp',
      rowKey: mid,
      updatedAt: record.updatedAt,
      payloadJson: JSON.stringify(record).slice(0, 30000),
    }, 'Replace');
    return record;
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

  async getGithubConfig(memberId, { readOnly = false } = {}) {
    if (!readOnly) await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    try {
      const row = await this.sessionsTable.getEntity('github_config', mid);
      return sanitizeStoredGithubConfig(JSON.parse(row.payloadJson));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async saveGithubConfig(memberId, config) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeGithubConfig(config);
    await this.sessionsTable.upsertEntity({
      partitionKey: 'github_config', rowKey: mid, payloadJson: JSON.stringify(githubConfigForStorage(safe)),
    }, 'Replace');
    return safe;
  }

  async patchGithubConfig(memberId, patch) {
    await this._ensureInit();
    const rowKey = sanitizeId(memberId), partitionKey = 'github_config';
    if (!rowKey) throw new Error('Invalid memberId');
    for (let attempt = 0; attempt < 8; attempt++) {
      let row;
      try { row = await this.sessionsTable.getEntity(partitionKey, rowKey); }
      catch (error) { if (error.statusCode !== 404) throw error; }
      const current = row ? sanitizeStoredGithubConfig(JSON.parse(row.payloadJson)) : { bindings: {} };
      const changes = typeof patch === 'function' ? patch(current) : patch;
      if (changes === null) return current;
      const saved = sanitizeGithubConfig({ ...current, ...changes });
      const entity = { partitionKey, rowKey, payloadJson: JSON.stringify(githubConfigForStorage(saved)) };
      try {
        if (row) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: row.etag });
        else await this.sessionsTable.createEntity(entity);
        return saved;
      } catch (error) {
        if (error.statusCode !== (row ? 412 : 409)) throw error;
      }
    }
    throw new Error('Concurrent GitHub configuration update exceeded retries.');
  }

  async getAzureConfig(memberId) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) return null;
    try {
      const entity = await this.sessionsTable.getEntity('azure_config', mid);
      return sanitizeAzureConfig(JSON.parse(entity.payloadJson));
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  async saveAzureConfig(memberId, config) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    if (!mid) throw new Error('Invalid memberId');
    const safe = sanitizeAzureConfig(config);
    await this.sessionsTable.upsertEntity({
      partitionKey: 'azure_config', rowKey: mid, payloadJson: JSON.stringify(safe),
    }, 'Replace');
    return safe;
  }

  async saveGame(game) {
    await this._ensureInit();
    const gameId = sanitizeId(game && game.gameId) || `gm_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const record = {
      ...game,
      gameId,
      createdAt: (game && game.createdAt) || now,
      updatedAt: now,
    };
    const rawJson = JSON.stringify(record);
    const packed = packMessagePayloadForTable(rawJson);
    const entity = {
      partitionKey: 'game',
      rowKey: gameId,
      memberId: sanitizeId(record.memberId || 'owner'),
      gameType: String(record.gameType || 'undercover').slice(0, 40),
      updatedAt: now,
      ...packed.fields,
    };
    if (packed.mode === 'blob') {
      const blobKey = ['werewolf', 'sandbox_rpg'].includes(record.gameType)
        ? `games/${gameId}/${crypto.randomUUID()}.json`
        : `games/${gameId}.json`;
      const client = this.blobContainer.getBlockBlobClient(blobKey);
      const buf = Buffer.from(rawJson, 'utf8');
      await client.uploadData(buf, {
        blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
      });
      entity.payloadBlobKey = blobKey;
    }
    if (record.gameType === 'werewolf' || record.gameType === 'sandbox_rpg') {
      try {
        if (game._storageEtag) await this.sessionsTable.updateEntity(entity, 'Replace', { etag: game._storageEtag });
        else await this.sessionsTable.createEntity(entity);
      } catch (error) {
        if (packed.mode === 'blob') await this.blobContainer.getBlockBlobClient(entity.payloadBlobKey).deleteIfExists();
        if (error.statusCode === 409 || error.statusCode === 412) {
          throw Object.assign(new Error('Game changed concurrently; reload and retry.'), { code: 'GAME_CONFLICT' });
        }
        throw error;
      }
    } else await this.sessionsTable.upsertEntity(entity, 'Replace');
    return record;
  }

  async getGame(gameId) {
    await this._ensureInit();
    const id = sanitizeId(gameId);
    if (!id) return null;
    try {
      const entity = await this.sessionsTable.getEntity('game', id);
      const unpacked = unpackMessagePayloadFromTable(entity);
      let raw = unpacked.json;
      if (unpacked.mode === 'blob' && unpacked.blobKey) {
        const client = this.blobContainer.getBlockBlobClient(unpacked.blobKey);
        const buf = await client.downloadToBuffer();
        raw = buf.toString('utf8');
      }
      const game = raw ? JSON.parse(raw) : null;
      if (game && ['werewolf', 'sandbox_rpg'].includes(game.gameType)) Object.defineProperty(game, '_storageEtag', { value: entity.etag });
      return game;
    } catch {
      return null;
    }
  }

  async listGamesForMember(memberId = '', { includeAll = false, gameType = '', limit = 40 } = {}) {
    await this._ensureInit();
    const mid = sanitizeId(memberId);
    const gtype = String(gameType || '').trim().toLowerCase();
    const filter = (!includeAll && mid) ? `PartitionKey eq 'game' and memberId eq '${escapeOdata(mid)}'` : "PartitionKey eq 'game'";
    const candidates = [];
    for await (const entity of this.sessionsTable.listEntities({ queryOptions: { filter } })) {
      if (gtype && entity.gameType && String(entity.gameType).toLowerCase() !== gtype) continue;
      candidates.push(entity);
    }
    const decoded = await mapWithConcurrency(candidates, WORK_ORDER_BLOB_READ_CONCURRENCY, async (entity) => {
      try {
        const unpacked = unpackMessagePayloadFromTable(entity);
        const raw = (unpacked.mode === 'blob' && unpacked.blobKey)
          ? (await this.blobContainer.getBlockBlobClient(unpacked.blobKey).downloadToBuffer()).toString('utf8') : unpacked.json;
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!includeAll && mid && parsed.memberId !== mid) return null;
        if (gtype && String(parsed.gameType || '').toLowerCase() !== gtype) return null;
        return parsed;
      } catch { return null; }
    });
    return decoded.filter(Boolean)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
  }

  async deleteGame(gameId) {
    await this._ensureInit();
    const id = sanitizeId(gameId);
    if (!id) return false;
    try {
      const entity = await this.sessionsTable.getEntity('game', id);
      await this.sessionsTable.deleteEntity('game', id);
      if (entity.gameType === 'werewolf' || entity.gameType === 'sandbox_rpg') {
        for await (const blob of this.blobContainer.listBlobsFlat({ prefix: `games/${id}/` })) {
          await this.blobContainer.getBlockBlobClient(blob.name).deleteIfExists();
        }
      }
      return true;
    } catch (error) {
      console.warn('[store] game deletion failed', id, error.message);
      return false;
    }
  }

  async mutateWorkOrder(roomId, workOrderId, mutator, { maxRetries = 8, executor } = {}) {
    await this._ensureInit();
    const rid = sanitizeId(roomId);
    const wid = sanitizeId(workOrderId);
    const pk = `wo_${rid}`;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      let entity;
      try {
        entity = await this.sessionsTable.getEntity(pk, wid);
      } catch (error) {
        if (error.statusCode === 404) return { workOrder: null, result: null };
        throw error;
      }
      const existing = await this._readWorkOrderPayload(entity);
      const outcome = await mutator(JSON.parse(JSON.stringify(existing)));
      if (!outcome || outcome.abort) {
        return { workOrder: existing, result: outcome ? outcome.result : null };
      }
      if (outcome.maintenance && entity.checkpointSessionId) return { workOrder: existing, result: null };
      if (entity.checkpointSessionId) await invalidateWakeCheckpoint(this, entity, outcome.checkpointGuard);
      if (outcome.checkpointGuard) {
        if (!entity.etag || entity.etag === '*') throw new Error('A checkpoint reservation requires a storage ETag.');
        try {
          await this.sessionsTable.updateEntity({ partitionKey: pk, rowKey: wid, ...outcome.checkpointGuard },
            'Merge', { etag: entity.etag });
          return { workOrder: existing, result: outcome.result };
        } catch (error) {
          if (error.statusCode === 412) continue;
          throw error;
        }
      }
      const patch = outcome.patch && typeof outcome.patch === 'object' ? outcome.patch : {};
      const nextOrder = { ...existing, ...patch, updatedAt: outcome.maintenance ? existing.updatedAt : new Date().toISOString() };
      Object.assign(nextOrder, closedHumanBoundaryPatch(nextOrder));
      const updated = outcome.maintenance ? nextOrder : fitWorkOrderRecordToBudget(nextOrder);
      const payloadFields = await this._packWorkOrderPayload(updated);
      try {
        const next = {
          partitionKey: pk,
          rowKey: wid,
          roomId: rid,
          updatedAt: updated.updatedAt,
          ...workOrderClaimFields(updated),
          ...payloadFields,
        };
        const claim = outcome.releaseExecutor ? { ...outcome.releaseExecutor, release: true } : executor;
        if (claim) {
          if (!await this._commitExecutor(rid, claim, ['update', next, 'Replace', { etag: entity.etag }], entity)) {
            if (payloadFields.payloadBlobKey) await this.blobContainer.getBlockBlobClient(payloadFields.payloadBlobKey).deleteIfExists();
            return { workOrder: existing, result: { staleExecutor: true } };
          }
        } else await writeOrder(this.sessionsTable, ['update', next, 'Replace', { etag: entity.etag }], entity);
        this._bumpLedgerRevision();
        return { workOrder: updated, result: outcome.result !== undefined ? outcome.result : null };
      } catch (err) {
        if (err && (err.statusCode === 412 || /PreconditionFailed|UpdateConditionNotSatisfied/i.test(String(err.message || '')))) {
          if (payloadFields.payloadBlobKey) {
            await this.blobContainer.getBlockBlobClient(payloadFields.payloadBlobKey).deleteIfExists({ abortSignal: roomSweepSignal() });
          }
          continue;
        }
        throw err;
      }
    }
    throw new Error('Concurrent work order update conflict exceeded retries.');
  }

  async appendMessage(sessionId, message, { insertOnly = false } = {}) {
    await this._ensureInit();
    const session = await this.getSession(sessionId);
    if (!session) throw new Error('Cannot append messages to a missing session.');
    assertSessionAllowsCloudMessage(session);
    const partitionKey = sanitizeId(sessionId);
    await this._ensureMessageIndex(partitionKey);
    const createdAt = message.createdAt || new Date().toISOString();
    const messageId = sanitizeId(message.messageId) || `m_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const explicitSeq = !insertOnly && Number.isSafeInteger(Number(message.seq)) && Number(message.seq) > 0
      ? Number(message.seq) : 0;
    const contentText = String(message.content || '');
    const preview = contentText.slice(0, 100);
    const hidden = message.hidden === true;
    const replyToMeta = normalizeReplyToMeta(message.replyToMeta);
    const compactMeta = normalizeCompactMeta(message.compactMeta);
    const buildEntry = (seq) => ({
      messageId,
      seq,
      sessionId,
      turnId: message.turnId || '',
      role: message.role || 'user',
      content: contentText,
      ...messageExecutionMeta(message), ...messageIndex.queuedMessageFields(message),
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
      ...(hidden ? { hidden: true } : {}),
      ...(Number.isSafeInteger(message.toolCallCount) ? { toolCallCount: message.toolCallCount } : {}),
      ...(message.reasoningMeta && typeof message.reasoningMeta === 'object' && !Array.isArray(message.reasoningMeta)
        ? { reasoningMeta: message.reasoningMeta }
        : {}),
      createdAt,
    });
    const written = await messageIndex.appendIndexedMessage(
      this.messagesTable, partitionKey, messageId, explicitSeq, insertOnly, session.messageSeq || 0, async (seq, { preceding, existing }) => {
        const entry = buildEntry(seq);
        if (message.enqueuedAt) entry.createdAt = existing?.createdAt || messageIndex.queuedMessageCreatedAt(createdAt, preceding?.createdAt);
        const serialized = JSON.stringify(entry);
        const packed = packMessagePayloadForTable(serialized);
        let discard;
        if (packed.mode === 'blob') {
          const blobKey = `messages/${partitionKey}/${messageId}_${crypto.randomBytes(12).toString('hex')}.json`;
          const client = this.blobContainer.getBlockBlobClient(blobKey);
          await client.uploadData(Buffer.from(serialized, 'utf8'), {
            abortSignal: roomSweepSignal(),
            blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
          });
          packed.fields.payloadBlobKey = blobKey;
          discard = () => client.deleteIfExists({ abortSignal: roomSweepSignal() });
        }
        const toolTelemetry = toolTelemetryProjection(entry, !message.workOrderWait && message.senderHostId);
        return { message: entry, fields: { ...packed.fields, ...toolTelemetry }, discard };
      }, Boolean(message.enqueuedAt),
    );
    if (written.existing) return this._decodeMessage(written.existing);
    const entry = written.message;
    await this.mutateSession(sessionId, (latest) => ({ patch: {
      messageSeq: Math.max(latest.messageSeq || 0, entry.seq),
      messageCount: Math.max(latest.messageCount || 0, written.count),
      ...(!hidden && (entry.seq >= (latest.messageSeq || 0) || explicitSeq) ? { lastMessagePreview: preview } : {}),
      ...(written.inserted ? contextPressurePatch(latest, entry) : {}),
    } }));
    return entry;
  }

  async _ensureMessageIndex(partitionKey) {
    return messageIndex.ensureIndex(this.messagesTable, partitionKey, (row) => this._decodeMessage(row));
  }

  async updateMessageRecoveryMeta(sessionId, receipt, rawMeta) {
    const recoveryMeta = sanitizeRecoveryMeta(rawMeta);
    const safeSid = sanitizeId(sessionId);
    const safeMid = sanitizeId(receipt.messageId);
    if (!recoveryMeta) throw new Error('Invalid message recovery metadata.');
    if (!safeSid || !safeMid || !receipt.createdAt) throw new Error('Recovery receipt identity is missing.');
    await this._ensureInit();
    if (!await this.getSession(safeSid)) throw new Error('Recovery receipt not found.');
    await this._ensureMessageIndex(safeSid);
    await messageIndex.annotateRecovery(this.messagesTable, safeSid, { ...receipt, messageId: safeMid },
      JSON.stringify(recoveryMeta), { abortSignal: roomSweepSignal() });
  }

  async getMessage(sessionId, messageId, { createdAt } = {}) {
    const safeSid = sanitizeId(sessionId);
    const safeMid = sanitizeId(messageId);
    if (!safeSid || !safeMid) return null;
    await this._ensureInit();
    let entity = await messageIndex.readMessage(this.messagesTable, safeSid, safeMid);
    if (!entity && !(await messageIndex.getIndexState(this.messagesTable, safeSid))?.ready) {
      if (createdAt) {
        const inserted = await getRow(this.messagesTable, safeSid, `once_${safeMid}`);
        const key = `${String(createdAt).replace(/\D/g, '').slice(0, 17)}_${safeMid}`.slice(0, 120);
        entity = inserted?.messageId === safeMid && inserted.createdAt === createdAt
          ? inserted : await getRow(this.messagesTable, safeSid, key);
      } else if (await this.getSession(safeSid)) {
        await this._ensureMessageIndex(safeSid);
        entity = await messageIndex.readMessage(this.messagesTable, safeSid, safeMid);
      }
    }
    return entity && (!createdAt || (entity.messageId === safeMid && entity.createdAt === createdAt))
      ? this._decodeMessage(entity) : null;
  }

  async getInsertedMessage(sessionId, messageId) {
    const safeSid = sanitizeId(sessionId);
    const safeMid = sanitizeId(messageId);
    if (!safeSid || !safeMid) return null;
    await this._ensureInit();
    const row = await messageIndex.readMessage(this.messagesTable, safeSid, safeMid)
      || await getRow(this.messagesTable, safeSid, `once_${safeMid}`);
    return row ? this._decodeMessage(row) : null;
  }

  async _decodeMessage(entity) {
    const payload = unpackMessagePayloadFromTable(entity);
    const json = payload.mode === 'blob' && payload.blobKey
      ? (await this._downloadJsonBlob(payload.blobKey)).toString('utf8') : payload.json;
    if (!json) throw new Error('Stored message payload is missing.');
    const message = JSON.parse(json);
    if (entity.recoveryMetaJson) message.recoveryMeta = JSON.parse(entity.recoveryMetaJson);
    return message;
  }

  async listMessages(sessionId, limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError(`listMessages limit must be a positive integer, received ${typeof limit}`);
    }
    return (await this.listMessagePage(sessionId, { limit })).messages;
  }

  async listToolTelemetrySessions(since, limit, abortSignal) {
    const filter = `PartitionKey eq 'session' and RowKey lt '${githubOperations.statusRowPrefix}' and updatedAt ge '${escapeOdata(since)}'`;
    const sessions = [];
    for await (const entity of sweepTableRows(this.sessionsTable, filter, '', limit, abortSignal)) {
      sessions.push(JSON.parse(unpackMessagePayloadFromTable(entity).json));
      if (sessions.length === limit) break;
    }
    return sessions;
  }

  async listToolTelemetryMessages(sessionId, limit, abortSignal) {
    return messageIndex.readToolTelemetry(this.messagesTable, sanitizeId(sessionId), limit, abortSignal);
  }

  async listMessagePage(sessionId, { limit = 60, before = '', after = '', readOnly = false, includeLegacy = false } = {}) {
    if (!readOnly) await this._ensureInit();
    const partitionKey = sanitizeId(sessionId);
    let state = await messageIndex.getIndexState(this.messagesTable, partitionKey);
    if (!state?.ready) {
      if (readOnly) {
        if (!includeLegacy || before || after) return { ...messagePage([], 0, false), unavailable: true };
        const rows = await messageIndex.readLegacyPage(this.messagesTable, partitionKey, limit + 1);
        const messages = await mapWithConcurrency(rows.slice(0, limit), WORK_ORDER_BLOB_READ_CONCURRENCY,
          (row) => this._decodeMessage(row));
        return messagePage(messages.sort(messageIndex.compareMessages), rows.length, rows.length > limit);
      }
      if (!await this.getSession(partitionKey)) return before || after ? null : messagePage([], 0, false);
      state = await this._ensureMessageIndex(partitionKey);
    }
    const page = await messageIndex.readPage(this.messagesTable, partitionKey, state, { limit, before, after });
    if (!page) return null;
    const messages = await mapWithConcurrency(page.rows, WORK_ORDER_BLOB_READ_CONCURRENCY,
      (row) => this._decodeMessage(row));
    return messagePage(messages, page.count, page.hasMore);
  }

  async saveRoomArtifact(sessionId, {
    artifactId = '',
    kind = 'report',
    filename = 'artifact.txt',
    mime = 'text/plain; charset=utf-8',
    content = '',
    buffer = null,
    createdBy = '',
  } = {}) {
    await this._ensureInit();
    const safeSid = sanitizeId(sessionId);
    if (!safeSid) throw new Error('Invalid sessionId for artifact.');
    assertSessionAllowsCloudMessage(await this.getSession(safeSid));
    const buf = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(String(content || ''), 'utf8');
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`Artifact exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB limit.`);
    }
    const id = sanitizeId(artifactId) || `art_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const safeName = String(filename || `${id}.txt`).replace(/[/\\]/g, '_').slice(0, 120);
    const safeKind = String(kind || 'report').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'report';
    const safeMime = String(mime || 'text/plain; charset=utf-8').slice(0, 100);
    const createdAt = new Date().toISOString();
    const blobKey = `artifacts/${safeSid}/${id}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    await client.uploadData(buf, {
      blobHTTPHeaders: { blobContentType: safeMime },
      metadata: {
        sessionid: safeSid,
        artifactid: id,
        kind: safeKind,
        filename: Buffer.from(safeName, 'utf8').toString('base64'),
        version: '1',
        sha256,
        createdby: sanitizeId(createdBy),
        createdat: createdAt,
      },
    });
    return {
      artifactId: id,
      sessionId: safeSid,
      kind: safeKind,
      filename: safeName,
      mime: safeMime,
      version: 1,
      sizeBytes: buf.length,
      sha256,
      createdBy: sanitizeId(createdBy),
      createdAt,
    };
  }

  async getRoomArtifact(sessionId, artifactId) {
    await this._ensureInit();
    const safeSid = sanitizeId(sessionId);
    const safeAid = sanitizeId(artifactId);
    if (!safeSid || !safeAid) return null;
    const blobKey = `artifacts/${safeSid}/${safeAid}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    try {
      const [props, buffer] = await Promise.all([
        client.getProperties(),
        client.downloadToBuffer(),
      ]);
      const meta = (props && props.metadata) || {};
      const filename = meta.filename
        ? Buffer.from(meta.filename, 'base64').toString('utf8')
        : safeAid;
      const sha256 = meta.sha256 || crypto.createHash('sha256').update(buffer).digest('hex');
      return {
        artifactId: safeAid,
        sessionId: safeSid,
        blobKey,
        kind: meta.kind || 'report',
        filename,
        mime: (props && props.contentType) || 'text/plain; charset=utf-8',
        version: Number(meta.version || 1),
        sizeBytes: buffer.length,
        sha256,
        createdBy: meta.createdby || '',
        createdAt: meta.createdat || '',
        buffer,
      };
    } catch {
      return null;
    }
  }

  async saveAttachment({ memberId, filename, mime, buffer, relativePath = '', sessionScope = '' }) {
    await this._ensureInit();
    const { mime: safeMime, ext } = validateAttachmentBuffer(buffer, mime, filename);
    const id = `${sessionScope ? 'tv_' : ''}${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const blobKey = `attachments/${sanitizeId(memberId)}/${id}`;
    const safeName = String(filename || id).slice(0, 120);
    const safeRelPath = sanitizeRelativePath(relativePath);
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    const metadata = {
      memberId: sanitizeId(memberId),
      filename: Buffer.from(safeName, 'utf8').toString('base64'),
      ...(safeRelPath ? { relativepath: Buffer.from(safeRelPath, 'utf8').toString('base64') } : {}),
      ...(sessionScope ? { sessionscope: sanitizeId(sessionScope) } : {}),
    };
    await client.uploadData(buffer, {
      blobHTTPHeaders: { blobContentType: safeMime },
      metadata,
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
    await this._ensureInit();
    const { mime: safeMime, ext } = validateAttachmentMetadata({
      filename,
      mime,
      size,
      maxBytes: this.storageCredential ? MAX_DIRECT_ATTACHMENT_BYTES : MAX_ATTACHMENT_BYTES,
    });
    const safeMemberId = sanitizeId(memberId);
    const safeName = String(filename || 'upload').slice(0, 120);
    const safeRelPath = sanitizeRelativePath(relativePath);
    if (!this.storageCredential) {
      return {
        mode: 'inline',
        maxBytes: MAX_ATTACHMENT_BYTES,
        memberId: safeMemberId,
        filename: safeName,
        relativePath: safeRelPath,
        mime: safeMime,
        size: Number(size),
      };
    }

    const { BlobSASPermissions, SASProtocol, generateBlobSASQueryParameters } = require('@azure/storage-blob');
    const id = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const blobKey = `attachments/${safeMemberId}/${id}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    const startsOn = new Date(Date.now() - 2 * 60 * 1000);
    const expiresOn = new Date(Date.now() + 15 * 60 * 1000);
    const sas = generateBlobSASQueryParameters({
      containerName: BLOB_CONTAINER,
      blobName: blobKey,
      permissions: BlobSASPermissions.parse('cw'),
      startsOn,
      expiresOn,
      protocol: SASProtocol.Https,
      contentType: safeMime,
    }, this.storageCredential).toString();

    const headers = {
      'x-ms-blob-type': 'BlockBlob',
      'Content-Type': safeMime,
      'x-ms-meta-memberid': safeMemberId,
      'x-ms-meta-filename': Buffer.from(safeName, 'utf8').toString('base64'),
    };
    if (safeRelPath) {
      headers['x-ms-meta-relativepath'] = Buffer.from(safeRelPath, 'utf8').toString('base64');
    }

    return {
      mode: 'sas',
      attachmentId: id,
      blobKey,
      filename: safeName,
      relativePath: safeRelPath,
      mime: safeMime,
      size: Number(size),
      uploadUrl: `${client.url}?${sas}`,
      headers,
      expiresAt: expiresOn.toISOString(),
    };
  }

  async getAttachmentDownloadSas(memberId, attachmentId, { usePublicBaseUrl = true } = {}) {
    if (!this.storageCredential || sanitizeId(attachmentId).startsWith('tv_')) return null;
    await this._ensureInit();
    const safeId = sanitizeId(attachmentId);
    const blobKey = `attachments/${sanitizeId(memberId)}/${safeId}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    try {
      const props = await client.getProperties();
      const encodedName = props.metadata && props.metadata.filename;
      const filename = encodedName
        ? Buffer.from(encodedName, 'base64').toString('utf8')
        : safeId;
      const mime = props.contentType || 'application/octet-stream';
      const disposition = buildContentDisposition(filename, mime, safeId);
      const { BlobSASPermissions, SASProtocol, generateBlobSASQueryParameters } = require('@azure/storage-blob');
      const startsOn = new Date(Date.now() - 2 * 60 * 1000);
      const expiresOn = new Date(Date.now() + 5 * 60 * 1000);
      const sas = generateBlobSASQueryParameters({
        containerName: BLOB_CONTAINER,
        blobName: blobKey,
        permissions: BlobSASPermissions.parse('r'),
        startsOn,
        expiresOn,
        protocol: SASProtocol.Https,
        contentType: mime,
        contentDisposition: disposition,
      }, this.storageCredential).toString();
      const rawSasUrl = `${client.url}?${sas}`;
      return {
        url: usePublicBaseUrl ? rewriteBlobPublicUrl(rawSasUrl, this.blobPublicBaseUrl) : rawSasUrl,
        filename,
        mime,
        size: props.contentLength || 0,
      };
    } catch {
      return null;
    }
  }

  async getAttachment(memberId, attachmentId) {
    await this._ensureInit();
    const safeId = sanitizeId(attachmentId);
    const blobKey = `attachments/${sanitizeId(memberId)}/${safeId}`;
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    try {
      const props = await client.getProperties();
      const buffer = await client.downloadToBuffer();
      const encodedName = props.metadata && props.metadata.filename;
      const filename = encodedName
        ? Buffer.from(encodedName, 'base64').toString('utf8')
        : safeId;
      return {
        blobKey,
        memberId,
        ...(props.metadata?.sessionscope ? { sessionScope: props.metadata.sessionscope } : {}),
        filename,
        mime: props.contentType || 'application/octet-stream',
        size: buffer.length,
        buffer,
      };
    } catch {
      return null;
    }
  }

  async createInvite({ tokenHash, memberId, deviceLabel = '', createdBy = 'owner', ttlSec = 600 }) {
    await this._ensureInit();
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
    await this.authTable.upsertEntity({
      partitionKey: 'invite',
      rowKey: tokenHash,
      memberId: record.memberId,
      consumed: false,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getInvite(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('invite', tokenHash);
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async consumeInvite(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('invite', tokenHash);
      const record = JSON.parse(entity.payloadJson);
      if (record.consumed || Date.now() > Date.parse(record.expiresAt)) {
        return false;
      }
      record.consumed = true;
      record.consumedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'invite',
        rowKey: tokenHash,
        memberId: record.memberId,
        consumed: true,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return true;
    } catch {
      return false;
    }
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
    await this._ensureInit();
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
    await this.authTable.upsertEntity({
      partitionKey: 'hostpair',
      rowKey: record.codeHash,
      consumed: false,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getHostPairingCode(codeHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('hostpair', String(codeHash || ''));
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async consumeHostPairingCode(codeHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('hostpair', String(codeHash || ''));
      const record = JSON.parse(entity.payloadJson);
      if (record.consumed || Date.now() > Date.parse(record.expiresAt)) {
        return null;
      }
      record.consumed = true;
      record.consumedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'hostpair',
        rowKey: record.codeHash,
        consumed: true,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return record;
    } catch {
      return null;
    }
  }

  async createChallenge({ challenge, type, memberId = '', inviteTokenHash = '', deviceLabel = '', ttlSec = 300 }) {
    await this._ensureInit();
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
    await this.authTable.upsertEntity({
      partitionKey: 'challenge',
      rowKey: key,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async consumeChallenge(challenge) {
    await this._ensureInit();
    const key = hashKey(challenge);
    try {
      const entity = await this.authTable.getEntity('challenge', key);
      await this.authTable.deleteEntity('challenge', key, { etag: entity.etag });
      const record = JSON.parse(entity.payloadJson);
      if (Date.now() > Date.parse(record.expiresAt)) return null;
      return record;
    } catch {
      return null;
    }
  }

  async createQrLogin({ tokenHash, pollSecretHash, deviceHint = '', ttlSec = 120 }) {
    await this._ensureInit();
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
    await this.authTable.upsertEntity({
      partitionKey: 'qrlogin',
      rowKey: record.tokenHash,
      expiresAt: record.expiresAt,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getQrLogin(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('qrlogin', String(tokenHash || ''));
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async decideQrLogin(tokenHash, { approve, memberId }) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('qrlogin', String(tokenHash || ''));
      const record = JSON.parse(entity.payloadJson);
      if (record.status !== 'pending' || record.consumed) return null;
      if (Date.now() > Date.parse(record.expiresAt)) return null;
      record.status = approve ? 'approved' : 'rejected';
      record.approvedMemberId = approve ? sanitizeId(memberId) : '';
      record.decidedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'qrlogin',
        rowKey: record.tokenHash,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return record;
    } catch {
      return null;
    }
  }

  async consumeQrLogin(tokenHash, pollSecretHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('qrlogin', String(tokenHash || ''));
      const record = JSON.parse(entity.payloadJson);
      if (record.consumed || record.status !== 'approved') return null;
      if (Date.now() > Date.parse(record.expiresAt)) return null;
      const a = Buffer.from(String(record.pollSecretHash || ''), 'utf8');
      const b = Buffer.from(String(pollSecretHash || ''), 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      record.consumed = true;
      record.consumedAt = new Date().toISOString();
      await this.authTable.updateEntity({
        partitionKey: 'qrlogin',
        rowKey: record.tokenHash,
        expiresAt: record.expiresAt,
        payloadJson: JSON.stringify(record),
      }, 'Replace', { etag: entity.etag });
      return record;
    } catch {
      return null;
    }
  }

  async savePasskey({ credentialId, memberId, publicKeyJwk, alg, signCount = 0, deviceLabel = '', transports = [] }) {
    await this._ensureInit();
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
    await this.authTable.upsertEntity({
      partitionKey: 'passkey',
      rowKey: hashKey(credentialId),
      memberId: record.memberId,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    return record;
  }

  async getPasskey(credentialId) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('passkey', hashKey(credentialId));
      return JSON.parse(entity.payloadJson);
    } catch {
      return null;
    }
  }

  async listPasskeys(memberId = null) {
    await this._ensureInit();
    const filter = memberId
      ? `PartitionKey eq 'passkey' and memberId eq '${escapeOdata(sanitizeId(memberId))}'`
      : "PartitionKey eq 'passkey'";
    const out = [];
    for await (const entity of this.authTable.listEntities({ queryOptions: { filter } })) {
      try {
        out.push(JSON.parse(entity.payloadJson));
      } catch {
        // skip
      }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async updatePasskeyUsage(credentialId, signCount) {
    await this._ensureInit();
    const existing = await this.getPasskey(credentialId);
    if (!existing) return null;
    const updated = {
      ...existing,
      signCount: Number(signCount || existing.signCount || 0),
      lastUsedAt: new Date().toISOString(),
    };
    await this.authTable.upsertEntity({
      partitionKey: 'passkey',
      rowKey: hashKey(credentialId),
      memberId: updated.memberId,
      payloadJson: JSON.stringify(updated),
    }, 'Replace');
    return updated;
  }

  async deletePasskey(credentialId) {
    await this._ensureInit();
    try {
      await this.authTable.deleteEntity('passkey', hashKey(credentialId));
      return true;
    } catch {
      return false;
    }
  }

  async saveAgentNode({ agentId, displayName, adapterType = 'dsh', adapterLabel, capabilities, tokenHash, allowedMembers = [], hiddenWorkspaces, enabled, roles, mutedDefects, defaultCopilotAccount }) {
    await this._ensureInit();
    const id = sanitizeId(agentId);
    if (!id) throw new Error('Invalid agentId.');
    const now = new Date().toISOString();
    const prev = await this.getAgentNode(id);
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
    await this.authTable.upsertEntity({
      partitionKey: 'agent',
      rowKey: id,
      payloadJson: JSON.stringify(record),
    }, 'Replace');
    this._bumpLedgerRevision();
    return record;
  }

  async getAgentNode(agentId, { readOnly = false, abortSignal } = {}) {
    if (!readOnly) await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('agent', sanitizeId(agentId), { abortSignal });
      return JSON.parse(entity.payloadJson);
    } catch (error) {
      if (readOnly && error.statusCode !== 404) throw error;
      return null;
    }
  }

  async listAgentNodes({ readOnly = false } = {}) {
    if (!readOnly) await this._ensureInit();
    const out = [];
    for await (const entity of this.authTable.listEntities({
      queryOptions: { filter: "PartitionKey eq 'agent'" },
    })) {
      try {
        out.push(JSON.parse(entity.payloadJson));
      } catch (error) {
        if (readOnly) throw error;
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async mutateAgentMutedDefects(agentId, mutate) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const row = await this.authTable.getEntity('agent', agentId);
        const node = JSON.parse(row.payloadJson);
        const current = node.mutedDefects || [];
        const mutedDefects = mutate(current);
        if (mutedDefects === current) return current;
        if (!row.etag || row.etag === '*') throw new Error('Agent mutation requires a storage ETag.');
        await this.authTable.updateEntity({
          partitionKey: 'agent', rowKey: agentId,
          payloadJson: JSON.stringify({ ...node, mutedDefects, updatedAt: new Date().toISOString() }),
        }, 'Merge', { etag: row.etag });
        this._bumpLedgerRevision();
        return mutedDefects;
      } catch (error) {
        if (error.statusCode === 404) return null;
        if (error.statusCode !== 412) throw error;
      }
    }
    throw Object.assign(new Error('Agent changed. Refresh and retry.'), { code: 'FLEET_MUTE_CONFLICT' });
  }

  async deleteAgentNode(agentId) {
    await this._ensureInit();
    const id = sanitizeId(agentId);
    await this.deleteHost(id);
    try {
      await this.authTable.deleteEntity('agent', id);
      this._bumpLedgerRevision();
      return true;
    } catch {
      return false;
    }
  }

  async createShare({ tokenHash, sessionId, title, sharedBy, messages = [], ttlSec = 7 * 86400 }) {
    await this._ensureInit();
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
    // Store snapshot JSON in Blob so large sessions never hit Azure Table's 64 KB property cap
    const blobKey = `shares/${tokenHash}.json`;
    const buf = Buffer.from(JSON.stringify(record), 'utf8');
    const client = this.blobContainer.getBlockBlobClient(blobKey);
    await client.uploadData(buf, {
      blobHTTPHeaders: { blobContentType: 'application/json; charset=utf-8' },
    });
    await this.authTable.upsertEntity({
      partitionKey: 'share',
      rowKey: tokenHash,
      shareId: record.shareId,
      sessionId: record.sessionId,
      expiresAt: record.expiresAt,
      blobKey,
    }, 'Replace');
    return record;
  }

  async getShare(tokenHash) {
    await this._ensureInit();
    try {
      const entity = await this.authTable.getEntity('share', tokenHash);
      if (!entity || Date.now() > Date.parse(entity.expiresAt)) return null;
      const blobKey = String(entity.blobKey || `shares/${tokenHash}.json`);
      const client = this.blobContainer.getBlockBlobClient(blobKey);
      const buf = await client.downloadToBuffer();
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return null;
    }
  }
}

Object.assign(AzureStorageStore.prototype, require('./turnTelemetryStore').azureTelemetryMethods);
observeCommittedOperations(AzureStorageStore);

module.exports = { AzureStorageStore };

import os from 'node:os';
import { normalizePhotoSamplingOptions } from './photoSampling.mjs';
import { sanitizeRollingUpdateSnapshot } from './supervisorDrain.mjs';
import { sanitizeUpgradeHealthSnapshot } from './upgradeHealth.mjs';
import {
  CONNECTOR_COMMAND_ACTIONS,
  SENSORY_CONNECTOR_ACTIONS,
  SUPPORTED_CONNECTOR_COMMANDS,
  buildConnectorDiagnosticsSnapshot,
  executeConnectorCommand,
  projectConnectorCommandResult,
} from './hubConnectorCommands.mjs';

export function resolveGatewayDeviceId(deviceId) {
  if (String(deviceId || '').trim()) return String(deviceId).trim();
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'host';
  return `stackchan-${host}`;
}

function normalizeLastDiagnostics(diag) {
  if (!diag || typeof diag !== 'object' || Array.isArray(diag)) return null;
  return {
    ...diag,
    lastSttError: diag.lastSttError ?? null,
    lastTtsError: diag.lastTtsError ?? null,
    lastTurnError: diag.lastTurnError ?? null,
  };
}

function truncateText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, maxLen);
}

function toNonNegInt(value, fallback = 0) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function buildUpdateStatusSnapshot(raw) {
  if (typeof raw === 'string') {
    const s = truncateText(raw, 80);
    return s || null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (raw.state !== undefined && raw.state !== null) {
    const state = truncateText(String(raw.state), 40);
    if (state) out.state = state;
  }
  if (raw.currentSha !== undefined && raw.currentSha !== null) {
    out.currentSha = truncateText(String(raw.currentSha), 64);
  }
  if (raw.failedSha !== undefined && raw.failedSha !== null) {
    out.failedSha = truncateText(String(raw.failedSha), 64);
  }
  const rawErr = raw.lastError !== undefined ? raw.lastError : raw.error;
  if (rawErr !== undefined && rawErr !== null) {
    out.lastError = truncateText(String(rawErr), 240);
  }
  if (raw.lastCheckedAt !== undefined && raw.lastCheckedAt !== null) {
    out.lastCheckedAt = truncateText(String(raw.lastCheckedAt), 40);
  }
  const rawUpdatedAt = raw.lastUpdatedAt !== undefined ? raw.lastUpdatedAt : raw.updatedAt;
  if (rawUpdatedAt !== undefined && rawUpdatedAt !== null) {
    out.lastUpdatedAt = truncateText(String(rawUpdatedAt), 40);
  }
  if (raw.rollingUpdate && typeof raw.rollingUpdate === 'object' && !Array.isArray(raw.rollingUpdate)) {
    const cleanRolling = sanitizeRollingUpdateSnapshot(raw.rollingUpdate);
    if (cleanRolling) out.rollingUpdate = cleanRolling;
  }
  const cleanUpgradeHealth = sanitizeUpgradeHealthSnapshot(raw.upgradeHealth);
  if (cleanUpgradeHealth) out.upgradeHealth = cleanUpgradeHealth;
  return Object.keys(out).length > 0 ? out : null;
}

export function buildAudioFrontendSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hp = Number(raw.highpassHz);
  return {
    denoiseAvailable: Boolean(raw.denoiseAvailable),
    denoiseBackend: truncateText(String(raw.denoiseBackend || ''), 40),
    vadAvailable: Boolean(raw.vadAvailable),
    vadBackend: truncateText(String(raw.vadBackend || ''), 40),
    highpassHz: Number.isFinite(hp) && hp >= 0 ? Math.min(2000, Math.floor(hp)) : 0,
  };
}

function getRecentAsrEntries(status, gateway) {
  if (gateway?.asrTelemetry && typeof gateway.asrTelemetry.getRecent === 'function') {
    try {
      const entries = gateway.asrTelemetry.getRecent(20);
      if (Array.isArray(entries)) return entries;
    } catch { /* ignore */ }
  }
  if (Array.isArray(status?.asrTelemetry?.recent)) {
    return status.asrTelemetry.recent.slice(0, 20);
  }
  if (typeof gateway?.getDiagnostics === 'function') {
    try {
      const diag = gateway.getDiagnostics({ logLimit: 1, asrLimit: 20 });
      if (Array.isArray(diag?.asrTelemetry?.recent)) return diag.asrTelemetry.recent;
    } catch { /* ignore */ }
  }
  return [];
}

function countConsecutiveAsrFailures(recent) {
  if (!Array.isArray(recent) || recent.length === 0) return 0;
  // asrTelemetry.getRecent() returns newest-first; detect oldest-first mocks via timestamps
  let newestFirst = true;
  if (recent.length >= 2) {
    const firstMs = Date.parse(recent[0]?.ts || '');
    const lastMs = Date.parse(recent[recent.length - 1]?.ts || '');
    if (Number.isFinite(firstMs) && Number.isFinite(lastMs) && firstMs < lastMs) {
      newestFirst = false;
    }
  }
  const ordered = newestFirst ? recent : [...recent].reverse();
  let count = 0;
  for (const entry of ordered) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.ok === false) count += 1;
    else break;
  }
  return count;
}

export function buildAsrHealthSnapshot(status, gateway) {
  const summary = status?.asrTelemetry && typeof status.asrTelemetry === 'object' && !Array.isArray(status.asrTelemetry)
    ? status.asrTelemetry
    : null;
  const recent = getRecentAsrEntries(status, gateway);
  const lastSttError = status?.lastDiagnostics?.lastSttError ?? null;
  if (!summary && recent.length === 0 && !lastSttError) return null;

  let consecutiveFailures = 0;
  if (recent.length > 0) {
    consecutiveFailures = countConsecutiveAsrFailures(recent);
  } else if (summary?.consecutiveFailures !== undefined && summary?.consecutiveFailures !== null) {
    consecutiveFailures = toNonNegInt(summary.consecutiveFailures, 0);
  }

  let lastFailedEntry = null;
  if (recent.length > 0) {
    let newestFirst = true;
    if (recent.length >= 2) {
      const firstMs = Date.parse(recent[0]?.ts || '');
      const lastMs = Date.parse(recent[recent.length - 1]?.ts || '');
      if (Number.isFinite(firstMs) && Number.isFinite(lastMs) && firstMs < lastMs) newestFirst = false;
    }
    const ordered = newestFirst ? recent : [...recent].reverse();
    lastFailedEntry = ordered.find((e) => e && typeof e === 'object' && e.ok === false) || null;
  } else if (summary?.lastAsr && typeof summary.lastAsr === 'object' && summary.lastAsr.ok === false) {
    lastFailedEntry = summary.lastAsr;
  }

  const sttErrMsg = typeof lastSttError === 'string'
    ? lastSttError
    : (lastSttError && typeof lastSttError === 'object' ? (lastSttError.message || lastSttError.code || '') : '');
  const lastError = truncateText(
    String(sttErrMsg || lastFailedEntry?.reason || lastFailedEntry?.errorCode || ''),
    240,
  );
  const lastProvider = truncateText(
    String(
      lastFailedEntry?.provider
      || (lastSttError && typeof lastSttError === 'object' ? lastSttError.provider : '')
      || summary?.lastAsr?.provider
      || status?.asrProvider
      || status?.speechProvider
      || '',
    ),
    40,
  );
  const lastFailedAt = truncateText(
    String(
      lastFailedEntry?.ts
      || (lastSttError && typeof lastSttError === 'object' ? lastSttError.at : '')
      || '',
    ),
    40,
  );

  return {
    total: toNonNegInt(summary?.total, recent.length),
    ok: toNonNegInt(summary?.ok, recent.filter((e) => e && e.ok === true).length),
    failed: toNonNegInt(summary?.failed, recent.filter((e) => e && e.ok === false).length),
    consecutiveFailures,
    lastError,
    lastProvider,
    lastFailedAt,
  };
}

const ASYNC_COMMANDS = new Set([
  'capture_photo', 'tv_capture_screen', 'device_show_image', 'screen_push', 'speak', 'phone_snapshot', 'phone_screenshot', 'phone_action',
]);

function capturePhotoCoalesceKey(payload) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const deviceId = String(p.deviceId || '').trim();
  const sessionId = String(p.sessionId || '').trim();
  const uploadToHub = Boolean(p.uploadToHub);
  const hasPrompt = Boolean(p.prompt);
  const { maxFrames, sourceMode } = normalizePhotoSamplingOptions(p);
  return JSON.stringify([deviceId, sessionId, uploadToHub, hasPrompt, maxFrames, sourceMode]);
}
const ALLOWED_BOOT_REASONS = new Set(['cold_start', 'hot_update', 'crash_restart', 'rollback_restart', 'process_restarted']);

export function buildRelayLifecycleSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const bootReason = truncateText(String(raw.bootReason || ''), 32).toLowerCase();
  const safeReason = ALLOWED_BOOT_REASONS.has(bootReason) ? bootReason : '';
  let lastExit = null;
  if (raw.lastExit && typeof raw.lastExit === 'object' && !Array.isArray(raw.lastExit)) {
    const le = raw.lastExit;
    const code = Number.isInteger(Number(le.code)) && le.code !== null && le.code !== '' ? Number(le.code) : null;
    const uptimeMs = Number.isFinite(Number(le.uptimeMs)) && Number(le.uptimeMs) >= 0 ? Math.round(Number(le.uptimeMs)) : null;
    lastExit = {
      at: truncateText(String(le.at || ''), 40),
      ...(code !== null ? { code } : {}),
      signal: truncateText(String(le.signal || ''), 24),
      ...(uptimeMs !== null ? { uptimeMs } : {}),
    };
  }
  const activatedAt = truncateText(String(raw.activatedAt || ''), 40);
  if (!safeReason && !lastExit && !activatedAt) return null;
  return {
    ...(safeReason ? { bootReason: safeReason } : {}),
    ...(lastExit ? { lastExit } : {}),
    ...(activatedAt ? { activatedAt } : {}),
  };
}

export function createHubDeviceSync({
  hubUrl = '',
  hostToken = '',
  deviceId = '',
  displayName = '',
  role = '',
  version = '0.1.0',
  bundleSha = '',
  startedAt = '',
  relayLifecycle = null,
  getRelayLifecycle = null,
  lanUrl = '',
  publicUrl = '',
  gateway,
  usageTracker = null,
  getCapabilityUsageDelta = null,
  ackCapabilityUsageDelta = null,
  onTriggerUpdate = null,
  intervalMs = 5000,
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  const baseUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const cleanHostToken = String(hostToken || '').trim();
  const resolvedStartedAt = String(startedAt || '').trim() || new Date().toISOString();
  const cleanRelayLifecycle = buildRelayLifecycleSnapshot(relayLifecycle);
  const configured = Boolean(baseUrl && cleanHostToken);
  const resolvedDeviceId = resolveGatewayDeviceId(deviceId);
  const resolvedDisplayName = String(displayName || '').trim() || resolvedDeviceId;
  const resolvedRole = String(role || '').trim().toLowerCase() === 'relay'
    ? 'relay'
    : (String(role || '').trim().toLowerCase() === 'device' ? 'device' : '');

  let timer = null;
  let inFlight = false;
  let followupNeeded = false;
  let flushScheduled = false;
  let stopped = false;
  let configRestored = false;
  let pendingCommandResults = [];
  const inFlightCommandIds = new Set();
  const inFlightCapturePhotos = new Map();

  function commandTrace(commandId, action) {
    return { commandId: /^cmd_[a-f0-9]{16}$/.test(commandId) ? commandId : '',
      action: /^[a-z_]{1,48}$/.test(action) ? action : 'unknown', at: new Date().toISOString() };
  }

  function enqueueCommandResult(commandId, action, result) {
    if (!commandId) return;
    const fields = projectConnectorCommandResult(action, result);
    if (action.startsWith('phone_')) result = { ok: fields.ok === true };
    if (action === 'screen_push') result = fields;
    if (action === 'device_show_image') result = { ok: fields.displayed === true || fields.cleared === true };
    const entry = { event: 'stackchan.command.completed', ...commandTrace(commandId, action), ok: result?.ok !== false,
      errorCode: result?.ok === false ? 'GATEWAY_COMMAND_FAILED' : '' };
    if (entry.ok) logger.info?.(JSON.stringify(entry));
    else logger.warn?.(JSON.stringify(entry));
    pendingCommandResults.push({
      commandId,
      action,
      ok: entry.ok,
      ...(!entry.ok && { errorCode: entry.errorCode }),
      ...(result?.error ? { error: String(result.error).slice(0, 240) } : {}),
      ...(result?.sessionId ? { sessionId: String(result.sessionId) } : {}),
      ...(typeof result?.frameCount === 'number' ? { frameCount: result.frameCount } : {}),
      ...(typeof result?.triggeredDeviceCapture === 'boolean' ? { triggeredDeviceCapture: result.triggeredDeviceCapture } : {}),
      ...(Array.isArray(result?.attachments) && result.attachments.length > 0 ? { attachments: result.attachments } : {}),
      ...(result?.diagnostics && typeof result.diagnostics === 'object' ? { diagnostics: result.diagnostics } : {}),
      ...(result?.voiceprints && typeof result.voiceprints === 'object' ? { voiceprints: result.voiceprints } : {}),
      ...fields,
      completedAt: new Date().toISOString(),
    });
    if (pendingCommandResults.length > 16) {
      pendingCommandResults = pendingCommandResults.slice(-16);
    }
  }

  function scheduleFollowupFlush() {
    if (stopped || pendingCommandResults.length === 0) return;
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      if (stopped || pendingCommandResults.length === 0) return;
      if (inFlight) {
        followupNeeded = true;
        return;
      }
      void beat({ isFollowup: true });
    });
  }

  function launchAsyncCommand(cmd, commandId, action, { allowFollowup = true } = {}) {
    if (commandId) {
      inFlightCommandIds.add(commandId);
    }
    let runPromise;
    if (action === 'capture_photo') {
      const key = capturePhotoCoalesceKey(cmd?.payload);
      runPromise = inFlightCapturePhotos.get(key);
      if (!runPromise) {
        const p = executeCommand(cmd).finally(() => {
          if (inFlightCapturePhotos.get(key) === p) {
            inFlightCapturePhotos.delete(key);
          }
        });
        inFlightCapturePhotos.set(key, p);
        runPromise = p;
      }
    } else {
      runPromise = executeCommand(cmd);
    }

    const scope = ['tv_capture_screen', 'phone_screenshot'].includes(action) ? { sessionId: cmd?.payload?.sessionId } : {};
    void runPromise.then(
      (result) => {
        if (commandId) {
          inFlightCommandIds.delete(commandId);
        }
        if (stopped || !commandId) return;
        enqueueCommandResult(commandId, action, { ...result, ...scope });
        if (allowFollowup) scheduleFollowupFlush();
      },
      (err) => {
        if (commandId) {
          inFlightCommandIds.delete(commandId);
        }
        if (stopped || !commandId) return;
        enqueueCommandResult(commandId, action, { ok: false, error: err?.message || String(err), ...scope });
        if (allowFollowup) scheduleFollowupFlush();
      },
    );
  }

  async function applyRestoreConfig(cfg) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    // Re-read after the request: a local command may have landed while restore was in flight.
    const local = gateway.getLocalAudioSettings?.() || {};
    let applied = false;
    if (cfg.computeBinding && (cfg.computeBinding.hostId || cfg.computeBinding.sessionId) && typeof gateway.bindCompute === 'function') {
      const r = gateway.bindCompute(cfg.computeBinding);
      if (r?.ok) applied = true;
    } else if (cfg.activeSession?.sessionId && typeof gateway.bindSession === 'function') {
      const r = gateway.bindSession(cfg.activeSession.sessionId, { alias: cfg.activeSession.alias || 'stackchan', reason: 'hub_restore' });
      if (r?.ok) applied = true;
    }
    if ((cfg.speechProvider || cfg.asrProvider || cfg.ttsProvider || cfg.speechVoice !== undefined || cfg.speechSpeed !== undefined || cfg.speechPitch !== undefined) && typeof gateway.setSpeechProvider === 'function') {
      const opts = {
        ...(cfg.speechVoice !== undefined ? { voice: cfg.speechVoice } : {}),
        ...(cfg.asrProvider ? { asrProvider: cfg.asrProvider } : {}),
        ...(cfg.ttsProvider ? { ttsProvider: cfg.ttsProvider } : {}),
        ...(cfg.speechSpeed !== undefined && cfg.speechSpeed !== null ? { speed: cfg.speechSpeed } : {}),
        ...(cfg.speechPitch !== undefined && cfg.speechPitch !== null ? { pitch: cfg.speechPitch } : {}),
      };
      const r = gateway.setSpeechProvider(cfg.speechProvider || '', opts);
      if (r?.ok) applied = true;
    }
    if (!local.volume && cfg.volume !== undefined && cfg.volume !== null && typeof gateway.setVolume === 'function') {
      const r = await gateway.setVolume(cfg.volume);
      if (r?.ok) applied = true;
    }
    if (cfg.speedPreset && !cfg.computeBinding?.speedPreset && typeof gateway.setSpeedPreset === 'function') {
      const r = gateway.setSpeedPreset(cfg.speedPreset);
      if (r?.ok) applied = true;
    }
    if (!local.voiceprintGatePolicy && cfg.voiceprintGatePolicy && typeof gateway.manageVoiceprints === 'function') {
      const r = gateway.manageVoiceprints({ action: 'set_policy', gatePolicy: cfg.voiceprintGatePolicy });
      if (r?.ok) applied = true;
    }
    if (!local.voiceprintMinScore && cfg.voiceprintMinScore !== undefined && cfg.voiceprintMinScore !== null && typeof gateway.manageVoiceprints === 'function') {
      const r = gateway.manageVoiceprints({ action: 'set_min_score', minScore: cfg.voiceprintMinScore });
      if (r?.ok) applied = true;
    }
    if (typeof gateway.manageVoiceprints === 'function') {
      const restore = (payload) => {
        const result = gateway.manageVoiceprints(payload);
        if (result?.ok) applied = true;
        else logger?.warn?.(`[stackchan] ${payload.action} restore failed: ${result?.error}`);
      };
      if (cfg.ownerProfileId === '') restore({ action: 'unbind_owner' });
      else if (cfg.ownerProfileId && !local.voiceprintOwner) restore({ action: 'bind_owner', id: cfg.ownerProfileId });
      if (typeof cfg.voiceprintAutoReadonlyHandoff === 'boolean') {
        restore({ action: 'set_auto_handoff', enabled: cfg.voiceprintAutoReadonlyHandoff });
      }
    }
    return applied;
  }

  async function executeCommand(cmd) {
    const type = String(cmd?.type || cmd?.action || '').trim();
    const payload = cmd?.payload && typeof cmd.payload === 'object' && !Array.isArray(cmd.payload)
      ? cmd.payload
      : {};

    try {
      switch (type) {
        case 'bind_session':
          return gateway.bindSession(payload.sessionId, {
            alias: payload.alias || '',
            reason: 'hub_remote',
          });
        case 'bind_compute':
          return typeof gateway.bindCompute === 'function'
            ? gateway.bindCompute(payload)
            : { ok: false, error: 'Gateway does not support bindCompute.' };
        case 'set_speed_preset':
          return typeof gateway.setSpeedPreset === 'function'
            ? gateway.setSpeedPreset(payload.speedPreset ?? payload.preset ?? '')
            : { ok: false, error: 'Gateway does not support setSpeedPreset.' };
        case 'bind_werewolf':
          return await gateway.bindWerewolf(payload.gameId, payload);
        case 'unbind_werewolf':
          return gateway.unbindWerewolf();
        case 'speak':
          return await gateway.speak(payload);
        case SENSORY_CONNECTOR_ACTIONS.device_take_photo:
          return await gateway.capturePhoto(payload);
        case 'screen_push':
          return await gateway.screenPush(payload, false, { sources: cmd.cameraSources ?? [], privacyMode: cmd.cameraPrivacy,
            gatewayId: resolvedDeviceId, gatewayName: resolvedDisplayName });
        case 'stage_show':
          return gateway.stageShow(payload);
        case 'stage_control':
          return gateway.stageControl(payload);
        case 'set_speech_provider': {
          if (typeof gateway.setSpeechProvider !== 'function') {
            return { ok: false, error: 'Gateway does not support setSpeechProvider.' };
          }
          const opts = {
            ...(payload.voice !== undefined ? { voice: payload.voice } : {}),
            ...(payload.asrProvider ? { asrProvider: payload.asrProvider } : {}),
            ...(payload.ttsProvider ? { ttsProvider: payload.ttsProvider } : {}),
            ...(payload.speed !== undefined ? { speed: payload.speed } : {}),
            ...(payload.pitch !== undefined ? { pitch: payload.pitch } : {}),
          };
          return gateway.setSpeechProvider(payload.provider || '', opts);
        }
        case 'set_volume':
          return typeof gateway.setVolume === 'function'
            ? await gateway.setVolume(payload.volume, { deviceId: payload.deviceId })
            : { ok: false, error: 'Gateway does not support setVolume.' };
        case 'set_relay_mode': {
          const rawMode = String(payload.mode || '').trim().toLowerCase();
          const mode = rawMode === 'auto' || rawMode === 'cloud' ? rawMode : 'lan';
          if (typeof gateway.setRelayRouting === 'function' && cmd?.__relayRouting) {
            const handoff = gateway.setRelayRouting(cmd.__relayRouting, {
              triggerHandoffReboot: cmd.__allowHandoffReboot === true && cmd.__relayRouting.selected === false,
            });
            return {
              ok: true,
              mode,
              selected: handoff?.selected !== false,
              otaStandby: Boolean(handoff?.otaStandby),
              ...(handoff?.rebootedDevices ? { rebootedDevices: handoff.rebootedDevices } : {}),
            };
          }
          return { ok: true, mode };
        }
        case 'move_head':
          return typeof gateway.moveHead === 'function'
            ? await gateway.moveHead(payload)
            : { ok: false, error: 'Gateway does not support moveHead.' };
        case 'set_led':
          return typeof gateway.setLed === 'function'
            ? await gateway.setLed(payload)
            : { ok: false, error: 'Gateway does not support setLed.' };
        case 'set_pipeline_mode':
          if (payload.deviceId) {
            return typeof gateway.setDevicePipelineMode === 'function'
              ? await gateway.setDevicePipelineMode(payload.deviceId, payload.mode)
              : { ok: false, error: 'Gateway does not support device pipeline mode.' };
          }
          return typeof gateway.setPipelineMode === 'function'
            ? await gateway.setPipelineMode(payload.mode)
            : { ok: false, error: 'Gateway does not support setPipelineMode.' };
        case 'manage_voiceprints':
          return typeof gateway.manageVoiceprints === 'function'
            ? gateway.manageVoiceprints(payload)
            : { ok: false, error: 'Gateway does not support manageVoiceprints.' };
        case 'trigger_update': {
          if (typeof process.send === 'function') {
            try {
              process.send({ type: 'trigger_update', commandId: cmd?.id || null });
            } catch (err) {
              logger.warn?.(`[stackchan-device-sync] IPC trigger_update send failed: ${err?.message || err}`);
            }
          }
          if (typeof onTriggerUpdate === 'function') {
            await onTriggerUpdate(payload, cmd);
          }
          return { ok: true, triggered: true };
        }
        case SENSORY_CONNECTOR_ACTIONS.device_get_diagnostics: {
          if (typeof gateway.getDiagnostics === 'function') {
            return {
              ok: true,
              diagnostics: gateway.getDiagnostics({
                sections: payload.sections,
                logLimit: payload.logLimit,
                asrLimit: payload.asrLimit,
              }),
            };
          }
          const st = gateway.getStatus();
          return {
            ok: true,
            diagnostics: {
              audioFrontend: st?.audioFrontend || null,
              asrCircuit: st?.asrCircuit || null,
              voiceprints: st?.voiceprints || null,
              recentFiltered: Array.isArray(st?.recentFiltered) ? st.recentFiltered.slice(0, 15) : [],
              lastDiagnostics: normalizeLastDiagnostics(st?.lastDiagnostics),
              telemetry: st?.telemetry || null,
              asrTelemetry: { summary: st?.asrTelemetry || null, recent: [] },
              e2eTelemetry: { summary: st?.e2eTelemetry || null, recent: [] },
              recentLogs: [],
            },
          };
        }
        default:
          if (CONNECTOR_COMMAND_ACTIONS.has(type)) {
            return await executeConnectorCommand(type, payload, gateway);
          }
          return { ok: false, error: 'Unknown gateway command.' };
      }
    } catch (err) {
      if (type.startsWith('phone_')) return { ok: false, code: 'PHONE_COMMAND_FAILED' };
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function beat({ isFollowup = false } = {}) {
    if (!configured) return { ok: false, skipped: true, reason: 'not_configured' };
    if (!gateway || typeof gateway.getStatus !== 'function') {
      return { ok: false, skipped: true, reason: 'no_gateway' };
    }
    if (inFlight) return { ok: false, skipped: true, reason: 'in_flight' };
    inFlight = true;

    const controller = new AbortController();
    const abortTimer = setTimeout(
      () => controller.abort(new Error(`Heartbeat timed out after ${timeoutMs}ms`)),
      Math.max(1000, Number(timeoutMs) || 10_000),
    );
    abortTimer.unref?.();

    let shouldAckFollowup = false;
    try {
      const status = gateway.getStatus();
      const localAudioSettings = gateway.getLocalAudioSettings?.();
      const hasLocalBinding = Boolean(status?.computeBinding?.hostId || status?.activeSession?.sessionId);
      const needsConfigRestore = !configRestored && !hasLocalBinding;
      const needsVoiceprintRestore = !configRestored && hasLocalBinding && Boolean(status?.voiceprints);
      const resultsToSend = pendingCommandResults.slice(0, 8);
      const audioFrontend = buildAudioFrontendSnapshot(status?.audioFrontend);
      const asrHealth = buildAsrHealthSnapshot(status, gateway);
      const updateStatus = buildUpdateStatusSnapshot(status?.updateStatus);
      const lastDiagnostics = normalizeLastDiagnostics(status?.lastDiagnostics);
      const lastSpeaker = lastDiagnostics?.lastSpeaker ?? status?.lastSpeaker ?? null;
      let usageSnapshot = null;
      try {
        usageSnapshot = usageTracker && typeof usageTracker.peekDelta === 'function'
          ? usageTracker.peekDelta()
          : (typeof getCapabilityUsageDelta === 'function' ? (getCapabilityUsageDelta() || null) : null);
      } catch (err) {
        logger.warn?.(`[stackchan-device-sync] capability usage delta read failed: ${err?.message || err}`);
        usageSnapshot = null;
      }
      const usageDeltaItems = Array.isArray(usageSnapshot?.items)
        ? usageSnapshot.items
        : (Array.isArray(usageSnapshot) ? usageSnapshot : null);
      const currentRelayLifecycle = typeof getRelayLifecycle === 'function'
        ? buildRelayLifecycleSnapshot(getRelayLifecycle())
        : cleanRelayLifecycle;
      const body = {
        deviceId: resolvedDeviceId,
        displayName: resolvedDisplayName,
        kind: 'stackchan',
        ...(resolvedRole ? { role: resolvedRole } : {}),
        version: String(version || '0.1.0'),
        supportedCommands: SUPPORTED_CONNECTOR_COMMANDS,
        bundleSha: String(bundleSha || ''),
        startedAt: resolvedStartedAt,
        ...(currentRelayLifecycle ? { relayLifecycle: currentRelayLifecycle } : {}),
        connectedHardware: Array.isArray(status?.connectedDevices) ? status.connectedDevices : [],
        lastHardwareSeenAt: status?.lastHardwareSeenAt || '',
        hardwareReachable: typeof status?.hardwareReachable === 'boolean' ? status.hardwareReachable : null,
        hardwareReachableCheckedAt: status?.hardwareReachableCheckedAt || '',
        activeSession: status?.activeSession || null,
        computeBinding: status?.computeBinding || null,
        werewolf: status?.werewolf || null,
        stage: status?.stage ? { kind: status.stage.kind, connectedClients: status.stage.connectedClients } : null,
        lanUrl: String(lanUrl || ''),
        ...(String(publicUrl || '').trim() ? { publicUrl: String(publicUrl).trim() } : {}),
        speechProvider: status?.speechProvider || '',
        asrProvider: status?.asrProvider || '',
        ttsProvider: status?.ttsProvider || '',
        speechVoice: status?.speechVoice || '',
        ...(typeof status?.speechSpeed === 'number' && Number.isFinite(status.speechSpeed) ? { speechSpeed: status.speechSpeed } : {}),
        ...(typeof status?.speechPitch === 'number' && Number.isFinite(status.speechPitch) ? { speechPitch: status.speechPitch } : {}),
        volume: status?.volume ?? null,
        ...((needsConfigRestore || needsVoiceprintRestore) && localAudioSettings ? { localAudioSettings } : {}),
        voiceCommands: status?.voiceCommands || null,
        telemetry: status?.telemetry || null,
        audioFrontend,
        asrHealth,
        diagnostics: {
          audioFrontend,
          lastDiagnostics,
          asrTelemetry: status?.asrTelemetry || null,
          e2eTelemetry: status?.e2eTelemetry || null,
          ...(status?.voiceprints ? { voiceprints: status.voiceprints } : {}),
          ...(status?.hardwareHealth ? { hardwareHealth: status.hardwareHealth } : {}),
          ...(lastSpeaker ? { lastSpeaker } : {}),
          ...(status?.asrCircuit ? { asrCircuit: status.asrCircuit } : {}),
          ...(Array.isArray(status?.recentFiltered) ? { recentFiltered: status.recentFiltered.slice(0, 15) } : {}),
          ...buildConnectorDiagnosticsSnapshot(status),
        },
        cachedFirmware: status?.cachedFirmware ?? null,
        updateStatus,
        ...(usageDeltaItems && usageDeltaItems.length > 0 ? { capabilityUsageDelta: usageDeltaItems } : {}),
        ...(needsConfigRestore ? { needsConfigRestore: true } : {}),
        ...(needsVoiceprintRestore ? { needsVoiceprintRestore: true } : {}),
        ...(resultsToSend.length > 0 ? { commandResults: resultsToSend } : {}),
      };

      const res = await fetchImpl(`${baseUrl}/api/devices/heartbeat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Hub-Host-Token': cleanHostToken,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        let snippet = '';
        try {
          const raw = typeof res.text === 'function' ? await res.text() : '';
          snippet = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200);
        } catch { /* ignore body read errors */ }
        logger.warn?.(
          `[stackchan-device-sync] heartbeat rejected with HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
        );
        try { gateway.recordHubHeartbeatResult?.({ ok: false, status: res.status, error: snippet || `HTTP ${res.status}` }); } catch { /* ignore */ }
        return { ok: false, status: res.status, ...(snippet ? { error: snippet } : {}) };
      }

      if (resultsToSend.length > 0) {
        pendingCommandResults = pendingCommandResults.slice(resultsToSend.length);
      }
      if (usageSnapshot && usageDeltaItems && usageDeltaItems.length > 0) {
        try {
          if (usageTracker && typeof usageTracker.ackDelta === 'function') {
            usageTracker.ackDelta(usageSnapshot);
          } else if (typeof ackCapabilityUsageDelta === 'function') {
            ackCapabilityUsageDelta(usageSnapshot);
          }
        } catch (err) {
          logger.warn?.(`[stackchan-device-sync] capability usage delta ack failed: ${err?.message || err}`);
        }
      }

      let data = {};
      try {
        data = await res.json();
      } catch {
        return { ok: false, error: 'invalid_json' };
      }

      configRestored = true;
      if ((needsConfigRestore || needsVoiceprintRestore) && data?.restoreConfig) {
        const { ownerProfileId, voiceprintAutoReadonlyHandoff } = data.restoreConfig;
        await applyRestoreConfig(needsConfigRestore ? data.restoreConfig : { ownerProfileId, voiceprintAutoReadonlyHandoff });
      }

      const relayRouting = data?.relayRouting && typeof data.relayRouting === 'object' && !Array.isArray(data.relayRouting)
        ? data.relayRouting
        : null;
      if (relayRouting && typeof gateway.setRelayRouting === 'function') {
        gateway.setRelayRouting(relayRouting);
      }

      const commands = Array.isArray(data?.commands) ? data.commands : [];
      const results = [];
      let handoffTriggeredInBatch = false;
      for (const cmd of commands) {
        if (stopped) break;
        const commandId = String(cmd?.commandId || cmd?.id || '').trim();
        const action = String(cmd?.type || cmd?.action || '').trim();
        if (commandId && inFlightCommandIds.has(commandId)) {
          continue;
        }
        logger.info?.(JSON.stringify({ event: 'stackchan.command.received', ...commandTrace(commandId, action) }));
        if (ASYNC_COMMANDS.has(action)) {
          launchAsyncCommand(cmd, commandId, action, { allowFollowup: !isFollowup });
          results.push({ id: commandId || null, type: action, result: { ok: true, async: true } });
          continue;
        }
        const allowHandoffReboot = action === 'set_relay_mode' && !handoffTriggeredInBatch;
        if (allowHandoffReboot) handoffTriggeredInBatch = true;
        const result = await executeCommand(relayRouting ? { ...cmd, __relayRouting: relayRouting, __allowHandoffReboot: allowHandoffReboot } : cmd);
        results.push({ id: commandId || null, type: action, result });
        if (commandId) {
          enqueueCommandResult(commandId, action, result);
          shouldAckFollowup = true;
        }
      }
      try { gateway.recordHubHeartbeatResult?.({ ok: true, status: res.status }); } catch { /* ignore */ }
      return { ok: true, executedCount: results.length, results };
    } catch (err) {
      logger.warn?.(`[stackchan-device-sync] heartbeat error: ${err?.message || err}`);
      try { gateway.recordHubHeartbeatResult?.({ ok: false, error: err }); } catch { /* ignore */ }
      return { ok: false, error: err?.message || String(err) };
    } finally {
      clearTimeout(abortTimer);
      inFlight = false;
      const shouldFlushFollowup = (!isFollowup && shouldAckFollowup) || followupNeeded;
      followupNeeded = false;
      if (shouldFlushFollowup && !stopped && pendingCommandResults.length > 0) {
        void beat({ isFollowup: true });
      }
    }
  }

  function start() {
    if (!configured || timer) return false;
    stopped = false;
    void beat();
    const period = Math.max(500, Number(intervalMs) || 5000);
    timer = setInterval(() => {
      void beat();
    }, period);
    timer.unref?.();
    return true;
  }

  function stop() {
    stopped = true;
    followupNeeded = false;
    flushScheduled = false;
    inFlightCommandIds.clear();
    inFlightCapturePhotos.clear();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    configured,
    deviceId: resolvedDeviceId,
    displayName: resolvedDisplayName,
    beat,
    start,
    stop,
  };
}

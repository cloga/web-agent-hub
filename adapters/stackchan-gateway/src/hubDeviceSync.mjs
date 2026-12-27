import os from 'node:os';

function defaultDeviceId() {
  const host = os.hostname().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'host';
  return `stackchan-${host}`;
}

export function createHubDeviceSync({
  hubUrl = '',
  hostToken = '',
  deviceId = '',
  displayName = '',
  role = '',
  version = '0.1.0',
  bundleSha = '',
  lanUrl = '',
  gateway,
  onTriggerUpdate = null,
  intervalMs = 5000,
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  const baseUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const cleanHostToken = String(hostToken || '').trim();
  const configured = Boolean(baseUrl && cleanHostToken);
  const resolvedDeviceId = String(deviceId || '').trim() || defaultDeviceId();
  const resolvedDisplayName = String(displayName || '').trim() || resolvedDeviceId;
  const resolvedRole = String(role || '').trim().toLowerCase() === 'relay'
    ? 'relay'
    : (String(role || '').trim().toLowerCase() === 'device' ? 'device' : '');

  let timer = null;
  let inFlight = false;
  let stopped = false;
  let configRestored = false;

  async function applyRestoreConfig(cfg) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    let applied = false;
    if (cfg.computeBinding && (cfg.computeBinding.hostId || cfg.computeBinding.sessionId) && typeof gateway.bindCompute === 'function') {
      const r = gateway.bindCompute(cfg.computeBinding);
      if (r?.ok) applied = true;
    } else if (cfg.activeSession?.sessionId && typeof gateway.bindSession === 'function') {
      const r = gateway.bindSession(cfg.activeSession.sessionId, { alias: cfg.activeSession.alias || 'stackchan', reason: 'hub_restore' });
      if (r?.ok) applied = true;
    }
    if ((cfg.speechProvider || cfg.speechVoice !== undefined) && typeof gateway.setSpeechProvider === 'function') {
      const r = gateway.setSpeechProvider(cfg.speechProvider || 'auto', cfg.speechVoice !== undefined ? { voice: cfg.speechVoice } : {});
      if (r?.ok) applied = true;
    }
    if (cfg.volume !== undefined && cfg.volume !== null && typeof gateway.setVolume === 'function') {
      const r = gateway.setVolume(cfg.volume);
      if (r?.ok) applied = true;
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
        case 'bind_werewolf':
          return await gateway.bindWerewolf(payload.gameId, payload);
        case 'unbind_werewolf':
          return gateway.unbindWerewolf();
        case 'speak':
          return await gateway.speak(payload);
        case 'capture_photo':
          return await gateway.capturePhoto(payload);
        case 'stage_show':
          return gateway.stageShow(payload);
        case 'stage_control':
          return gateway.stageControl(payload);
        case 'set_speech_provider':
          return typeof gateway.setSpeechProvider === 'function'
            ? gateway.setSpeechProvider(payload.provider, payload.voice !== undefined ? { voice: payload.voice } : {})
            : { ok: false, error: 'Gateway does not support setSpeechProvider.' };
        case 'set_volume':
          return typeof gateway.setVolume === 'function'
            ? gateway.setVolume(payload.volume)
            : { ok: false, error: 'Gateway does not support setVolume.' };
        case 'set_relay_mode':
          return { ok: true, mode: payload.mode === 'cloud' ? 'cloud' : 'lan' };
        case 'move_head':
          return typeof gateway.moveHead === 'function'
            ? gateway.moveHead(payload)
            : { ok: false, error: 'Gateway does not support moveHead.' };
        case 'set_led':
          return typeof gateway.setLed === 'function'
            ? gateway.setLed(payload)
            : { ok: false, error: 'Gateway does not support setLed.' };
        case 'set_pipeline_mode':
          return typeof gateway.setPipelineMode === 'function'
            ? gateway.setPipelineMode(payload.mode)
            : { ok: false, error: 'Gateway does not support setPipelineMode.' };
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
        default:
          logger.warn?.(`[stackchan-device-sync] ignoring unknown remote command: ${type || '(empty)'}`);
          return { ok: false, error: `Unknown command: ${type}` };
      }
    } catch (err) {
      logger.warn?.(`[stackchan-device-sync] command ${type || '(unknown)'} failed: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function beat() {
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

    try {
      const status = gateway.getStatus();
      const hasLocalBinding = Boolean(status?.computeBinding?.hostId || status?.activeSession?.sessionId);
      const needsConfigRestore = !configRestored && !hasLocalBinding;
      const body = {
        deviceId: resolvedDeviceId,
        displayName: resolvedDisplayName,
        kind: 'stackchan',
        ...(resolvedRole ? { role: resolvedRole } : {}),
        version: String(version || '0.1.0'),
        bundleSha: String(bundleSha || ''),
        connectedHardware: Array.isArray(status?.connectedDevices) ? status.connectedDevices : [],
        lastHardwareSeenAt: status?.lastHardwareSeenAt || '',
        activeSession: status?.activeSession || null,
        computeBinding: status?.computeBinding || null,
        werewolf: status?.werewolf || null,
        stage: status?.stage || null,
        lanUrl: String(lanUrl || ''),
        speechProvider: status?.speechProvider || '',
        speechVoice: status?.speechVoice || '',
        volume: status?.volume ?? null,
        voiceCommands: status?.voiceCommands || null,
        updateStatus: status?.updateStatus ?? null,
        ...(needsConfigRestore ? { needsConfigRestore: true } : {}),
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
        logger.warn?.(`[stackchan-device-sync] heartbeat rejected with HTTP ${res.status}`);
        return { ok: false, status: res.status };
      }

      let data = {};
      try {
        data = await res.json();
      } catch {
        return { ok: false, error: 'invalid_json' };
      }

      configRestored = true;
      if (needsConfigRestore && data?.restoreConfig) {
        await applyRestoreConfig(data.restoreConfig);
      }

      const commands = Array.isArray(data?.commands) ? data.commands : [];
      const results = [];
      for (const cmd of commands) {
        if (stopped) break;
        const result = await executeCommand(cmd);
        results.push({ id: cmd?.id || null, type: cmd?.type || cmd?.action || '', result });
      }
      return { ok: true, executedCount: results.length, results };
    } catch (err) {
      logger.warn?.(`[stackchan-device-sync] heartbeat error: ${err?.message || err}`);
      return { ok: false, error: err?.message || String(err) };
    } finally {
      clearTimeout(abortTimer);
      inFlight = false;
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

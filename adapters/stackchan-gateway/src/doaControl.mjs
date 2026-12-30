/**
 * Dual-mic DOA device MCP transport helpers (self.robot.get_doa_status / set_doa_tracking)
 * and authenticated HTTP /control/doa handler.
 */

import { parseMcpJsonResult } from './deviceMcpClient.mjs';
import {
  GAZE_ARBITRATION_MODES,
  DEFAULT_GAZE_ARBITRATION_MODE,
  DOA_GROUND_TRUTH_LABELS,
  DOA_COOLDOWN_MIN_MS,
  DOA_COOLDOWN_MAX_MS,
  DOA_DEFAULT_COOLDOWN_MS,
  normalizeGazeArbitrationMode,
  normalizeGroundTruthLabel,
  normalizeDoaStatusPayload,
  toFiniteNum,
} from './doaTelemetry.mjs';

function parseOptionalBool(raw) {
  if (raw === undefined) return { provided: false, valid: true, value: undefined };
  if (typeof raw === 'boolean') return { provided: true, valid: true, value: raw };
  return { provided: true, valid: false, value: undefined };
}

function parseOptionalCooldownMs(raw) {
  if (raw === undefined) return { provided: false, valid: true, value: undefined };
  const n = toFiniteNum(raw, null, 0);
  if (n === null) return { provided: true, valid: false, value: undefined };
  return { provided: true, valid: true, value: Math.max(DOA_COOLDOWN_MIN_MS, Math.min(DOA_COOLDOWN_MAX_MS, n)) };
}

function isUnsupportedMcpError(err) {
  const msg = String(err?.message || err || '');
  return err?.code === 'MCP_UNSUPPORTED' || /Unknown tool|not found|unsupported/i.test(msg);
}

export async function fetchDeviceDoaStatus({ mcpClient, device, timeoutMs = 1500, signal = null } = {}) {
  if (!device || device?.conn?.readyState !== 'open') {
    return { ok: false, available: false, reason: 'device_disconnected', error: 'Device is not connected.' };
  }
  if (!device.mcpSupported) {
    return { ok: false, available: false, reason: 'unsupported', error: 'Device does not support MCP.' };
  }
  if (device.mcpTools instanceof Set && !device.mcpTools.has('self.robot.get_doa_status')) {
    return { ok: false, available: false, reason: 'unsupported', error: 'Firmware does not expose self.robot.get_doa_status.' };
  }
  try {
    const raw = await mcpClient.callTool(device, 'self.robot.get_doa_status', {}, {
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const parsed = parseMcpJsonResult(raw);
    const status = normalizeDoaStatusPayload(parsed);
    if (!status) {
      return { ok: false, available: false, reason: 'invalid_response', error: 'Invalid DOA status response.' };
    }
    return { ok: true, ...status };
  } catch (err) {
    const msg = err?.message || String(err);
    if (isUnsupportedMcpError(err)) return { ok: false, available: false, reason: 'unsupported', error: msg };
    if (err?.code === 'MCP_TIMEOUT') return { ok: false, available: false, reason: 'timeout', error: msg };
    if (err?.code === 'DEVICE_DISCONNECTED') return { ok: false, available: false, reason: 'device_disconnected', error: msg };
    if (err?.code === 'ABORTED') return { ok: false, available: false, reason: 'aborted', error: msg };
    return { ok: false, available: false, reason: 'error', error: msg };
  }
}

export async function applyDeviceDoaTracking({
  mcpClient,
  device,
  enabled,
  invert,
  cooldownMs,
  cooldown_ms,
  fallbackConfig = null,
  timeoutMs = 2000,
  signal = null,
} = {}) {
  const parsedEnabled = parseOptionalBool(enabled);
  const parsedInvert = parseOptionalBool(invert);
  if (cooldownMs !== undefined && cooldown_ms !== undefined && !parseOptionalCooldownMs(cooldown_ms).valid) {
    return { ok: false, error: 'cooldownMs must be a finite number.' };
  }
  const parsedCooldown = parseOptionalCooldownMs(cooldownMs !== undefined ? cooldownMs : cooldown_ms);
  if (!parsedEnabled.valid) return { ok: false, error: 'enabled must be a boolean.' };
  if (!parsedInvert.valid) return { ok: false, error: 'invert must be a boolean.' };
  if (!parsedCooldown.valid) return { ok: false, error: 'cooldownMs must be a finite number.' };
  if (!parsedEnabled.provided && !parsedInvert.provided && !parsedCooldown.provided) {
    return { ok: false, error: 'At least one of enabled, invert, or cooldownMs is required.' };
  }
  if (!device || device?.conn?.readyState !== 'open') {
    return { ok: false, available: false, unsupported: false, reason: 'device_disconnected', error: 'Device is not connected.' };
  }
  if (!device.mcpSupported) {
    return { ok: false, available: false, unsupported: true, reason: 'unsupported', error: 'Device does not support MCP.' };
  }
  if (device.mcpTools instanceof Set && !device.mcpTools.has('self.robot.set_doa_tracking')) {
    return { ok: false, available: false, unsupported: true, reason: 'unsupported', error: 'Firmware does not expose self.robot.set_doa_tracking.' };
  }

  let baseEnabled = fallbackConfig?.enabled !== undefined ? Boolean(fallbackConfig.enabled) : true;
  let baseInvert = fallbackConfig?.invert !== undefined ? Boolean(fallbackConfig.invert) : false;
  let baseCooldownMs = toFiniteNum(fallbackConfig?.cooldownMs, DOA_DEFAULT_COOLDOWN_MS, 0) ?? DOA_DEFAULT_COOLDOWN_MS;
  if (!parsedEnabled.provided || !parsedInvert.provided || !parsedCooldown.provided) {
    const current = await fetchDeviceDoaStatus({
      mcpClient,
      device,
      timeoutMs: Math.min(Math.max(200, Number(timeoutMs) || 2000), 1500),
      signal,
    });
    if (current.available) {
      baseEnabled = current.enabled;
      baseInvert = current.invert;
      baseCooldownMs = current.cooldownMs;
    } else if (
      current.reason === 'unsupported'
      || current.reason === 'device_disconnected'
      || current.reason === 'aborted'
      || !fallbackConfig?.available
    ) {
      return {
        ok: false,
        available: false,
        unsupported: current.reason === 'unsupported',
        reason: current.reason,
        error: current.error || 'Unable to read current DOA configuration before partial update.',
      };
    }
  }

  const nextEnabled = parsedEnabled.provided ? parsedEnabled.value : baseEnabled;
  const nextInvert = parsedInvert.provided ? parsedInvert.value : baseInvert;
  const nextCooldownMs = parsedCooldown.provided ? parsedCooldown.value : baseCooldownMs;

  try {
    await mcpClient.callTool(
      device,
      'self.robot.set_doa_tracking',
      { enabled: nextEnabled, invert: nextInvert, cooldown_ms: nextCooldownMs },
      { timeoutMs, ...(signal ? { signal } : {}) },
    );
    return { ok: true, available: true, enabled: nextEnabled, invert: nextInvert, cooldownMs: nextCooldownMs };
  } catch (err) {
    const msg = err?.message || String(err);
    const unsupported = isUnsupportedMcpError(err);
    return {
      ok: false,
      available: false,
      unsupported,
      reason: unsupported ? 'unsupported' : (err?.code === 'MCP_TIMEOUT' ? 'timeout' : 'error'),
      error: msg,
    };
  }
}

export function createDoaControlHandler({
  devices,
  hardwareCtrl,
  speakerGaze,
  doaTelemetry,
  turnTrace = null,
  listenMode = null,
  selectTargetDevices,
  onArbitrationModeChange = null,
} = {}) {
  const resolveTargets = (deviceId = '') => {
    const clean = String(deviceId || '').trim();
    if (typeof selectTargetDevices === 'function') return selectTargetDevices(clean);
    if (!devices) return [];
    const list = Array.from(devices.values()).filter((d) => d?.conn?.readyState === 'open');
    return clean ? list.filter((d) => d.id === clean) : list;
  };

  async function handleGet({ deviceId = '', probe = false, limit = 50 } = {}) {
    const cleanId = String(deviceId || '').trim();
    const shouldProbe = probe === true || probe === '1' || probe === 'true';
    const probed = [];
    if (shouldProbe) {
      const targets = resolveTargets(cleanId);
      for (const dev of targets) {
        probed.push(await doaTelemetry.probeDevice(dev, {
          hardwareCtrl,
          speakerGaze,
          trigger: 'probe',
          listenState: listenMode?.getState?.(dev.id)?.mode || 'ambient',
          force: true,
        }));
      }
    }
    return {
      ok: true,
      arbitrationMode: speakerGaze?.getArbitrationMode?.() || DEFAULT_GAZE_ARBITRATION_MODE,
      arbitrationModes: GAZE_ARBITRATION_MODES,
      devices: doaTelemetry.getDeviceStates({ devices, speakerGaze, deviceId: cleanId }),
      summary: doaTelemetry.getSummary(cleanId),
      recent: doaTelemetry.getRecent({ deviceId: cleanId, limit }),
      ...(shouldProbe ? { probedCount: probed.length } : {}),
    };
  }

  async function handlePost(body = {}) {
    const cleanId = String(body.deviceId || '').trim();
    const action = String(body.action || '').trim().toLowerCase();

    if (action === 'reset') {
      const cleared = doaTelemetry.reset(cleanId);
      return {
        ok: true,
        action: 'reset',
        cleared,
        arbitrationMode: speakerGaze?.getArbitrationMode?.() || DEFAULT_GAZE_ARBITRATION_MODE,
        summary: doaTelemetry.getSummary(cleanId),
      };
    }

    if (action === 'mark') {
      const groundTruth = normalizeGroundTruthLabel(body.groundTruth);
      if (!groundTruth) {
        return { ok: false, error: `groundTruth must be one of: ${DOA_GROUND_TRUTH_LABELS.join(', ')}` };
      }
      const targets = resolveTargets(cleanId);
      const targetDev = targets[0] || null;
      if (!targetDev) {
        return { ok: false, error: cleanId ? `Device not connected: ${cleanId}` : 'No connected StackChan devices.' };
      }
      const sample = await doaTelemetry.probeDevice(targetDev, {
        hardwareCtrl,
        speakerGaze,
        trigger: 'mark',
        groundTruth,
        listenState: listenMode?.getState?.(targetDev.id)?.mode || 'ambient',
        turnTrace,
        force: true,
      });
      return { ok: true, action: 'mark', sample, summary: doaTelemetry.getSummary(cleanId) };
    }

    if (action === 'probe') {
      return handleGet({ deviceId: cleanId, probe: true, limit: body.limit ?? 50 });
    }
    if (action) return { ok: false, error: `Unsupported action: ${action}` };

    const hasArb = body.arbitrationMode !== undefined && body.arbitrationMode !== null && String(body.arbitrationMode).trim() !== '';
    const hasDoaParams = body.enabled !== undefined || body.invert !== undefined || body.cooldownMs !== undefined || body.cooldown_ms !== undefined;
    if (!hasArb && !hasDoaParams) {
      return { ok: false, error: 'Provide arbitrationMode, enabled/invert/cooldownMs, or action (mark/reset/probe).' };
    }

    const prevMode = speakerGaze?.getArbitrationMode?.() || DEFAULT_GAZE_ARBITRATION_MODE;
    let validatedMode = prevMode;
    if (hasArb) {
      const normalizedMode = normalizeGazeArbitrationMode(body.arbitrationMode);
      if (!normalizedMode) {
        return { ok: false, error: `arbitrationMode must be one of: ${GAZE_ARBITRATION_MODES.join(', ')}` };
      }
      validatedMode = normalizedMode;
    }

    const chkSync = parseOptionalBool(body.syncDeviceDoa);
    if (!chkSync.valid) return { ok: false, error: 'syncDeviceDoa must be a boolean.' };

    const targets = resolveTargets(cleanId);
    if (hasDoaParams) {
      const chkEnabled = parseOptionalBool(body.enabled);
      const chkInvert = parseOptionalBool(body.invert);
      const chkCd = parseOptionalCooldownMs(body.cooldownMs !== undefined ? body.cooldownMs : body.cooldown_ms);
      const chkCdAlt = body.cooldownMs !== undefined && body.cooldown_ms !== undefined ? parseOptionalCooldownMs(body.cooldown_ms) : { valid: true };
      if (!chkEnabled.valid) return { ok: false, error: 'enabled must be a boolean.' };
      if (!chkInvert.valid) return { ok: false, error: 'invert must be a boolean.' };
      if (!chkCd.valid || !chkCdAlt.valid) return { ok: false, error: 'cooldownMs must be a finite number.' };
      if (targets.length === 0) {
        return { ok: false, error: cleanId ? `Device not connected: ${cleanId}` : 'No connected StackChan devices.' };
      }
    }

    const shouldAutoSyncDoa = hasArb && !hasDoaParams && chkSync.value !== false;
    const effectiveEnabled = body.enabled !== undefined
      ? body.enabled
      : (shouldAutoSyncDoa ? (validatedMode !== 'visual_only') : undefined);

    const results = [];
    if (hasDoaParams || (shouldAutoSyncDoa && targets.length > 0)) {
      for (const dev of targets) {
        const cachedDev = doaTelemetry.getDeviceStates({ devices, speakerGaze, deviceId: dev.id })[0]?.doa;
        const res = await hardwareCtrl.setDoaTracking(dev, {
          ...(effectiveEnabled !== undefined ? { enabled: effectiveEnabled } : {}),
          ...(body.invert !== undefined ? { invert: body.invert } : {}),
          ...(body.cooldownMs !== undefined ? { cooldownMs: body.cooldownMs } : {}),
          ...(body.cooldown_ms !== undefined ? { cooldown_ms: body.cooldown_ms } : {}),
          ...(cachedDev?.available ? { fallbackConfig: cachedDev } : {}),
        });
        if (res?.ok) doaTelemetry.updateConfigCache(dev.id, res);
        results.push({ deviceId: dev.id, ...res });
      }
    }

    const syncedCount = results.filter((r) => r.ok).length;
    if (hasDoaParams && syncedCount === 0) {
      const firstErr = results[0] || { error: 'Failed to update DOA tracking.' };
      return {
        ok: false,
        arbitrationMode: prevMode,
        available: Boolean(firstErr.available),
        unsupported: Boolean(firstErr.unsupported),
        reason: firstErr.reason || 'error',
        error: firstErr.error || 'Failed to update DOA tracking.',
        results,
      };
    }

    if (hasArb) {
      speakerGaze?.setArbitrationMode?.(validatedMode);
      onArbitrationModeChange?.(validatedMode);
    }

    return {
      ok: true,
      arbitrationMode: validatedMode,
      arbitrationModes: GAZE_ARBITRATION_MODES,
      syncedDevices: syncedCount,
      results,
      devices: doaTelemetry.getDeviceStates({ devices, speakerGaze, deviceId: cleanId }),
      summary: doaTelemetry.getSummary(cleanId),
    };
  }

  async function handleHttpControl(method, reqUrl, body) {
    if (method === 'GET') {
      const result = await handleGet({
        deviceId: reqUrl.searchParams.get('deviceId') || '',
        probe: reqUrl.searchParams.get('probe') || '',
        limit: Number(reqUrl.searchParams.get('limit') || 50),
      });
      return { handled: true, result };
    }
    if (method === 'POST') {
      const result = await handlePost(body || {});
      return { handled: true, result };
    }
    return { handled: false };
  }

  return { handleGet, handlePost, handleHttpControl };
}

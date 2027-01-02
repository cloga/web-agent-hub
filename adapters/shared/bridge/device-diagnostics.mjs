const DIAGNOSTIC_FIELDS = {
  summary: ['volume', 'lastDiagnostics', 'telemetry', 'turnTrace', 'ambientGate', 'cloudConnectivity'],
  asr: ['asrCircuit', 'asrTelemetry'], e2e: ['e2eTelemetry'], logs: ['recentLogs'], doa: ['doaTelemetry'],
  hardware: ['hardwareHealth', 'visionWatch'], voiceprints: ['voiceprints', 'recentFiltered'], audio: ['audioFrontend', 'audioDiag'],
};
const DIAGNOSTIC_SECTIONS = [...Object.keys(DIAGNOSTIC_FIELDS), 'all'];

function diagnosticLimit(raw, fallback, max) {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return Number.isFinite(n) && n !== 0 ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
}

// Older gateways may ignore section filters; the relay can also add empty fields.
function selectDiagnostics(raw, sections) {
  if (!raw || !Array.isArray(sections) || sections.includes('all')) return raw ?? null;
  const keys = ['ok', 'truncated', ...sections.flatMap((section) => DIAGNOSTIC_FIELDS[section])];
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(raw, key)).map((key) => [key, raw[key]]));
}

export function buildDeviceDiagnosticsTool({
  bridge, sessionId, signal, lookup, notify, dispatchDeviceCommand, waitForDeviceCommandResult,
}) {
  return {
    name: 'device_get_diagnostics',
    description: 'Fetch live uncached device gateway diagnostics only when get_quick_summary is insufficient. Pass explicit sections (avoid omitting on voice turns) and do not repeat back-to-back calls.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        deviceId: { type: 'string', description: 'Optional target deviceId (defaults to accessible StackChan).' },
        relayId: { type: 'string', description: 'Optional specific LAN relay deviceId.' },
        sections: { type: 'array', items: { type: 'string', enum: DIAGNOSTIC_SECTIONS }, minItems: 1, description: 'Omit for all sections.' },
        logLimit: { type: 'integer', minimum: 1, maximum: 60, default: 15 },
        asrLimit: { type: 'integer', minimum: 1, maximum: 30, default: 8 },
      },
    },
    async execute({ deviceId = '', relayId = '', sections, logLimit = 15, asrLimit = 8 } = {}) {
      if (sections !== undefined && sections !== 'all' && (!Array.isArray(sections) || !sections.length
        || !sections.every((s) => DIAGNOSTIC_SECTIONS.includes(s)))) {
        return { ok: false, error: 'Invalid diagnostics sections.' };
      }
      notify('直连拉取设备实时诊断、ASR 遥测与近期日志（零 LLM）…');
      const payload = {
        logLimit: diagnosticLimit(logLimit, 15, 60),
        asrLimit: diagnosticLimit(asrLimit, 8, 30),
        ...(Array.isArray(sections) ? { sections: [...new Set(sections)] } : {}),
        ...(relayId ? { relayId: String(relayId).trim() } : {}),
      };
      const dispatched = await dispatchDeviceCommand(bridge, { sessionId, deviceId, action: 'get_diagnostics', payload });
      if (!dispatched.ok) return dispatched;
      if (!dispatched.deviceOnline) {
        return { ok: false, deviceId: dispatched.deviceId, deviceOnline: false, error: 'Target device is currently offline.' };
      }
      if (!dispatched.commandId) return dispatched;
      const target = { deviceId: dispatched.deviceId, commandId: dispatched.commandId };
      const waited = await waitForDeviceCommandResult(bridge, {
        sessionId, ...target, timeoutMs: 10_000, pollIntervalMs: 250, lookup, signal,
      });
      if (!waited.ok) {
        return { ok: false, ...target, status: waited.status, error: waited.error || 'Timed out waiting for device diagnostics.' };
      }
      const cmdRes = waited.result || {};
      if (cmdRes.ok === false) return { ok: false, ...target, error: cmdRes.error || 'Device diagnostics command failed.' };
      return {
        ok: true,
        deviceId: dispatched.deviceId,
        diagnostics: selectDiagnostics(cmdRes.diagnostics, sections),
        completedAt: cmdRes.completedAt || '',
      };
    },
  };
}

import { redactToolOutputSecrets } from './toolGuards.mjs';

const targets = new Set([
  'device_get_diagnostics', 'get_host_telemetry', 'list_devices', 'read_session_reference', 'get_quick_summary',
]);
const privateLabels = new Set([
  'displayName', 'machine', 'activeRelay', 'speakerName', 'userName', 'email', 'phoneNumber',
  'ownerProfileId', 'title', 'workspaceTitle', 'lastMessagePreview', 'wifiSsid', 'transcript', 'transcriptPreview',
  'account', 'address', 'ip', 'ipAddress', 'name', 'password', 'accessToken', 'apiKey', 'authorization',
  'cookie', 'secret', 'token', 'ssid', 'speaker', 'user', 'text', 'prompt', 'reply',
]);

// Repeated samples share column labels, never values. Keep heterogeneous
// objects as objects: missing, null, zero and false have different meanings.
function project(value) {
  if (Array.isArray(value)) {
    const rows = value.map(project);
    if (rows.length < 2 || !rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return rows;
    const columns = Object.keys(rows[0]);
    if (!columns.length || !rows.every(row => Object.keys(row).length === columns.length
      && columns.every(key => Object.hasOwn(row, key)))) return rows;
    return { columns, rows: rows.map(row => columns.map(key => row[key])) };
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key, item]) => !(privateLabels.has(key) && typeof item === 'string'))
      .map(([key, item]) => [key, project(item)]));
  }
  if (typeof value === 'string') {
    return value.replace(/\b[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}\b/gi, '[redacted]')
      .replace(/\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, '[redacted]');
  }
  return value;
}

export function presentVoiceResult(meter, metrics, name, args, value) {
  const guard = meter?.guard;
  if (!guard?.optIn || !guard.spill || !meter.sliceSchema || !(meter.stackchan || guard.isVoiceTurn === true)
    || !targets.has(name) || value?.ok !== true || value.error || value.isError || value.success === false
    || value.spillId || value.readback || value.resultType === 'failure') return value;
  if (name === 'get_quick_summary' && Object.values(value.sections ?? {}).some(s => s?.sectionStatus === 'forbidden')) return value;
  if (name === 'read_session_reference' && (args?.refSessionId || args?.messageId || value.mode !== 'directory'
    || !Array.isArray(value.references) || value.messages || value.content)) return value;

  try {
    const raw = redactToolOutputSecrets(JSON.stringify(value)).text;
    if (raw.length < 512 || raw.length > 4 * 1024 * 1024) return value;
    const compact = { ...project(JSON.parse(raw)), readback: 'read_tool_output_slice', spillId: `spill_${'0'.repeat(32)}` };
    const text = JSON.stringify(compact);
    if (text.length >= raw.length || (guard.maxOutputChars && text.length > guard.maxOutputChars)) return value;
    const { spillId } = guard.spill.saveRedacted(raw);
    if (!spillId || !guard.spill.owns(spillId)) {
      metrics.voiceSlimFailures = (metrics.voiceSlimFailures ?? 0) + 1;
      return value;
    }
    compact.spillId = spillId;
    metrics.toolSpills++;
    metrics.toolCharsSaved += raw.length - text.length;
    // The shared post-tool hook counts the actual inline characters on both SDKs.
    meter.toolOutputRawChars += raw.length - text.length;
    meter.slimmingMode = 'voice_tool_compact';
    return compact;
  } catch {
    // Never log parser or filesystem errors containing a result fragment.
    metrics.voiceSlimFailures = (metrics.voiceSlimFailures ?? 0) + 1;
    return value;
  }
}

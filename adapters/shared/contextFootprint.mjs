import { isToolAllowedUnderLocalEditPolicy, resolveTurnExecutionMode, toolPolicyPrompt } from './policy.mjs';

const buckets = ['fixedInstructions', 'toolSchemas', 'toolOutputs', 'historyMetadata', 'userInput'];
// The bridge, tool builders and both SDK executors share the turn signal. Never
// key by session: a replacement turn can overlap one that is still draining.
const prepared = new WeakMap();
const meters = new WeakMap();

function measure(text) {
  // UTF-16 for slice offsets; a conservative multilingual proxy, not SDK usage.
  return { chars: text.length, estimatedTokens: Math.ceil(Buffer.byteLength(text) / 3) };
}

function add(bucket, text) {
  const { chars, estimatedTokens } = measure(text);
  bucket.chars += chars;
  bucket.estimatedTokens += estimatedTokens;
}

function emptyMeter() {
  return {
    ...Object.fromEntries(buckets.map(key => [key, measure('')])),
    toolOutputRawChars: 0, slimmingMode: 'off',
  };
}

export function contextFootprint(raw) {
  if (!raw || !['off', 'voice_tool_compact'].includes(raw.slimmingMode)) return undefined;
  const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
  if (!count(raw.toolOutputRawChars) || !buckets.every(k =>
    count(raw[k]?.chars) && count(raw[k].estimatedTokens))) return undefined;
  const total = buckets.reduce((n, k) => n + raw[k].chars, 0);
  const result = {};
  for (const key of buckets) {
    const { chars, estimatedTokens } = raw[key];
    result[key] = { chars, estimatedTokens, sharePct: total ? Math.round(chars / total * 10000) / 100 : 0 };
  }
  return { ...result, toolOutputRawChars: raw.toolOutputRawChars,
    toolOutputInlinedChars: result.toolOutputs.chars, slimmingMode: raw.slimmingMode };
}

function schema({ name, description, parameters }) {
  return JSON.stringify({ name, description, parameters });
}

export function observeDirectSchemas(signal, tools, executionMode) {
  if (!signal) return;
  const meter = emptyMeter();
  for (const tool of tools) {
    if (executionMode === 'readonly' && !isToolAllowedUnderLocalEditPolicy(tool.name, 'readonly', { kind: 'custom-tool' })) continue;
    add(meter.toolSchemas, schema(tool));
  }
  prepared.set(signal, meter);
}

export function observeTurnInput(active, payload) {
  const signal = active?.activityState?.signal;
  if (!signal) return;
  const meter = prepared.get(signal) ?? emptyMeter();
  const prompt = String(payload.prompt || '');
  const boundary = /^\s*\[StackChan 语音对话\][\s\S]*?\n\n用户语音(?:（说话人：[^\n]*?）)?：\n?/.exec(prompt)?.[0] ?? '';
  const localEditPolicy = active.activityState.projectLeadLocalEditPolicy || (payload.isSuperMaster ? payload.localEditPolicy : '');
  const executionMode = resolveTurnExecutionMode(payload, localEditPolicy);
  const instructions = [
    (payload.isSuperMaster || payload.sessionRole === 'project_coordinator') && payload.superMasterSystemPrompt,
    toolPolicyPrompt({ executionMode, localEditPolicy }), active.interactiveWrap?.instructions, boundary,
  ].filter(Boolean).join('\n\n');
  meter.fixedInstructions = measure(instructions);
  meter.userInput = measure(prompt.slice(boundary.length));
  meter.stackchan = payload.phaseProfile === 'stackchan';
  const timeline = payload.groupTimeline;
  if (timeline) {
    const ids = Array.isArray(timeline.inlinedMessageIds) ? timeline.inlinedMessageIds : [];
    const index = Array.isArray(timeline.indexedMessages)
      ? timeline.indexedMessages.map(m => ({ messageId: m?.messageId, seq: m?.seq })) : [];
    if (ids.length || index.length) meter.historyMetadata = measure(JSON.stringify({ ids, index }));
  }
  prepared.set(signal, meter);
}

export function preparedFootprint(signal) {
  return contextFootprint(prepared.get(signal));
}

export function createToolMetrics() {
  const meter = emptyMeter();
  const metrics = {
    toolSpills: 0, toolCharsSaved: 0, readCacheHits: 0, softBudgetNudges: 0,
    get contextFootprint() { return meter.bound ? contextFootprint(meter) : undefined; },
  };
  meters.set(metrics, meter);
  return metrics;
}

export function observeSliceSchema(metrics, spec) {
  const meter = meters.get(metrics);
  if (meter) meter.sliceSchema = measure(schema(spec));
}

export function bindTurnMeter(metrics, signal) {
  const meter = meters.get(metrics);
  if (!meter) return;
  if (meter.bound) return meter;
  meter.bound = true;
  const input = prepared.get(signal);
  if (input) {
    for (const key of ['fixedInstructions', 'userInput', 'historyMetadata']) meter[key] = input[key];
    meter.toolSchemas = { ...input.toolSchemas };
    meter.stackchan = input.stackchan;
  }
  if (meter.sliceSchema) {
    meter.toolSchemas.chars += meter.sliceSchema.chars;
    meter.toolSchemas.estimatedTokens += meter.sliceSchema.estimatedTokens;
  }
  return meter;
}

export function configureToolMeter(metrics, options) {
  const meter = meters.get(metrics);
  if (meter) meter.guard = options;
}

export function observeToolOutput(metrics, rawChars, inlined) {
  const meter = meters.get(metrics);
  if (!meter) return;
  meter.toolOutputRawChars += rawChars;
  add(meter.toolOutputs, inlined);
}

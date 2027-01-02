import { withAbortSignal } from './abortable.mjs';
import { bindTurnMeter } from './contextFootprint.mjs';
import { presentVoiceResult } from './voiceToolOutput.mjs';

// Scheduling only, never authorization. Unknown tools and side effects are barriers.
const INDEPENDENT_READS = new Set([
  'list_devices', 'device_get_diagnostics', 'smart_home_list', 'weather_get', 'werewolf_get_status',
  'get_host_telemetry', 'list_projects', 'get_project_directory', 'get_global_directory',
  'list_repo_pull_requests', 'get_task_status', 'read_session_reference', 'read_memory_entries',
  'read_tool_output_slice',
]);

export const isIndependentRead = (name) => INDEPENDENT_READS.has(name);

function reusable(value) {
  if (typeof value === 'string' && /^\s*\{/.test(value)) {
    try { value = JSON.parse(value); } catch { return false; }
  }
  return value != null && value.ok !== false && value.success !== false && !value.isError
    && !value.error && value.resultType !== 'failure' && !value.localPath && !value.localPaths;
}

function readKey(name, args) {
  // Hub arguments are JSON. Avoid collisions for unexpected non-JSON input.
  try {
    return JSON.stringify([name, args], (_, value) => {
      if (value === null || typeof value === 'string' || typeof value === 'boolean'
        || Number.isFinite(value) || Array.isArray(value)) return value;
      if (typeof value !== 'object') throw new TypeError('Non-JSON argument');
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
    });
  } catch {
    return null;
  }
}

export function createReadonlyToolExecutor({ concurrency = process.env.HUB_READONLY_TOOL_CONCURRENCY, signal, metrics } = {}) {
  const meter = bindTurnMeter(metrics, signal);
  const n = typeof concurrency === 'string' && concurrency.trim() ? Number(concurrency) : concurrency;
  const cap = Number.isFinite(n) ? Math.max(1, Math.min(8, Math.floor(n))) : 4;
  const flights = new Map();
  const completed = new Map();
  let readCacheHits = 0;
  const queue = [];
  let running = 0;
  let exclusive = false;

  function drain() {
    while (queue.length && !exclusive && running < cap) {
      if (running && !queue[0].read) return;
      const { read, run, resolve, reject } = queue.shift();
      exclusive = !read;
      running++;
      Promise.resolve().then(() => withAbortSignal(() => run(signal), signal))
        .then(resolve, reject).finally(() => {
          running--;
          exclusive = false;
          drain();
        });
    }
  }

  function invalidate() {
    flights.clear();
    completed.clear();
  }

  function execute(call) {
    const result = schedule(call);
    // Cache the original, not a pointer that can expire on LRU eviction.
    return meter?.guard?.optIn
      ? result.then(value => presentVoiceResult(meter, metrics, call.name, call.args, value))
      : result;
  }

  function schedule({ name, args = {}, run, dependsOn = [] }) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const read = INDEPENDENT_READS.has(name) && !dependsOn.length;
    if (!read) invalidate();
    // Never queue an emergency stop behind a pending receipt.
    const action = name === 'device_command' && args?.action;
    if (action === 'stop') {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].action !== 'drive') continue;
        queue.splice(i, 1)[0].resolve({ ok: false, error: 'Motion cancelled by emergency stop.', doNotRetry: true });
      }
      return withAbortSignal(() => run(signal), signal);
    }
    const key = read && readKey(name, args);
    if (key && flights.has(key)) return flights.get(key);
    if (key && completed.has(key)) {
      const value = completed.get(key);
      completed.delete(key);
      completed.set(key, value);
      readCacheHits++;
      if (metrics) metrics.readCacheHits++;
      return Promise.resolve(value);
    }
    const result = new Promise((resolve, reject) => {
      queue.push({ action, read, run, resolve, reject });
      drain();
    });
    if (key) {
      flights.set(key, result);
      const clear = () => { if (flights.get(key) === result) flights.delete(key); };
      result.then((value) => {
        // A queued barrier may already have invalidated this flight. Slice
        // reads must always revalidate ownership/eviction after completion.
        if (flights.get(key) !== result) return;
        clear();
        if (name === 'read_tool_output_slice' || !reusable(value)) return;
        completed.set(key, value);
        if (completed.size > 64) completed.delete(completed.keys().next().value);
      }, clear);
    }
    return result;
  }

  // SDKs submit individual callbacks. For batches, dependencies refer to earlier
  // call IDs (or input indices); a dependent call fences the preceding group.
  function executeBatch(calls) {
    const seen = new Set();
    return Promise.allSettled(calls.map((call, index) => {
      const id = call.id ?? index;
      const deps = call.dependsOn ?? [];
      if (seen.has(id) || !Array.isArray(deps) || !deps.every((dep) => seen.has(dep))) {
        return Promise.reject(new Error('Invalid tool dependency order'));
      }
      seen.add(id);
      return execute(call);
    }));
  }

  return { execute, executeBatch, invalidate, get readCacheHits() { return readCacheHits; } };
}

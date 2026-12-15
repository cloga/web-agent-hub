import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';

const SAMPLE_INTERVAL_MS = 15_000;
const SAMPLE_TTL_MS = 60_000;
const WORKER_KIND = 'web-agent-hub:host-load';
const UNKNOWN = 'unknown';
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const bucket = (part, total) => Math.round((part / total) * 10) * 10;

async function loadMachineSeed(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, randomBytes(32), { flag: 'wx', mode: 0o600 });
    // Publish a complete seed without overwriting one won by another adapter.
    await link(tmp, file).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  } finally {
    await rm(tmp, { force: true });
  }
  return readFile(file);
}

export async function loadMachineGroupId(hubUrl, file = process.env.WEB_AGENT_HUB_MACHINE_GROUP_FILE
  || path.join(os.homedir(), '.web-agent-hub', 'machine-group.seed')) {
  const origin = new URL(hubUrl).origin;
  const seed = await loadMachineSeed(file);
  if (seed.length !== 32) throw new Error('Invalid machine group seed');
  return `mg_${createHmac('sha256', seed).update(`web-agent-hub:machine-group:v1:${origin}`).digest('hex').slice(0, 32)}`;
}

function sumCpuTimes(cpus) {
  if (!cpus.length) return null;
  let busy = 0;
  let idle = 0;
  for (const { times } of cpus) {
    const values = [times.user, times.nice, times.sys, times.irq, times.idle];
    if (values.some((value) => !Number.isFinite(value) || value < 0)) return null;
    busy += times.user + times.nice + times.sys + times.irq;
    idle += times.idle;
  }
  return { busy, idle, cores: cpus.length };
}

export function createHostLoadSampler({
  cpuTimes = os.cpus, totalMem = os.totalmem, freeMem = os.freemem, now = monotonicMs,
} = {}) {
  let previous;
  return () => {
    let cpu;
    let memoryPct = UNKNOWN;
    let failed = false;
    try {
      cpu = sumCpuTimes(cpuTimes());
    } catch {
      failed = true;
    }
    try {
      const total = totalMem();
      const free = freeMem();
      if (Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0 && free <= total) {
        memoryPct = bucket(total - free, total);
      }
    } catch {
      failed = true;
    }
    const at = now();
    let cpuPct = UNKNOWN;
    if (cpu && previous?.cores === cpu.cores && at - previous.at <= SAMPLE_TTL_MS) {
      const busy = cpu.busy - previous.busy;
      const idle = cpu.idle - previous.idle;
      if (busy >= 0 && idle >= 0 && busy + idle > 0) cpuPct = bucket(busy, busy + idle);
    }
    previous = cpu ? { ...cpu, at } : null;
    return { cpuPct, memoryPct, at, failed: failed || !cpu || memoryPct === UNKNOWN };
  };
}

export function snapshotHostLoad(sample, now = monotonicMs()) {
  const ageMs = now - sample?.at;
  if (ageMs >= 0 && ageMs <= SAMPLE_TTL_MS && (sample.cpuPct !== UNKNOWN || sample.memoryPct !== UNKNOWN)) {
    return { cpuPct: sample.cpuPct, memoryPct: sample.memoryPct, freshness: 'fresh', ageMs };
  }
  return { cpuPct: UNKNOWN, memoryPct: UNKNOWN, freshness: UNKNOWN };
}

if (workerData === WORKER_KIND && parentPort) {
  const sample = createHostLoadSampler();
  const publish = () => parentPort.postMessage(sample());
  publish();
  setInterval(publish, SAMPLE_INTERVAL_MS);
}

export function createHostTelemetry({ hubUrl, logger, seedFile }) {
  let running;
  return {
    start() {
      if (running) return;
      const state = running = {};
      loadMachineGroupId(hubUrl, seedFile).then((id) => { state.machineGroupId = id; }, () => {
        logger.warn('[web-agent-hub] Machine grouping unavailable; check the local seed file.');
      });
      try {
        const worker = state.worker = new Worker(new URL(import.meta.url), {
          workerData: WORKER_KIND, env: {}, execArgv: [],
        });
        worker.on('message', (sample) => {
          if (sample.failed && !state.sample?.failed) logger.warn('[web-agent-hub] Some host load measurements are unavailable.');
          state.sample = sample;
        });
        worker.on('error', () => { state.sample = undefined; });
        worker.once('exit', () => {
          state.sample = undefined;
          if (running === state) logger.warn('[web-agent-hub] Host load sampler exited; reporting unknown.');
        });
        worker.unref();
      } catch {
        logger.warn('[web-agent-hub] Host load sampler could not start; reporting unknown.');
      }
    },
    stop() {
      const worker = running?.worker;
      running = undefined;
      return worker?.terminate().catch(() => logger.warn('[web-agent-hub] Host load sampler could not stop.'));
    },
    snapshot() {
      return {
        ...(running?.machineGroupId ? { machineGroupId: running.machineGroupId } : {}),
        loadSummary: snapshotHostLoad(running?.sample),
      };
    },
  };
}
